# depsview

Lists all dependencies and transitive dependencies of a Python, npm, Go, or Rust project. For each package it shows the resolved version, release dates, and total number of published versions. All data is fetched live — no local Python, Node.js, Go, or Rust installation required.

Built with [Claude Code](https://claude.ai/code).

**Data sources:** [PyPI](https://pypi.org/) for Python packages, [registry.npmjs.org](https://registry.npmjs.org) for npm packages, [api.npmjs.org](https://github.com/npm/registry/blob/main/docs/download-counts.md) for npm download counts, [proxy.golang.org](https://proxy.golang.org/) for Go modules, [crates.io](https://crates.io/) for Rust crates, [api.github.com](https://docs.github.com/en/rest) for GitHub URL support, [pypistats.org](https://pypistats.org/) for Python download statistics (optional), [deps.dev](https://deps.dev/) for security signals — malware, pulled versions, critical vulnerabilities, deprecation (optional, `--deps-dev`).

## Requirements

Node.js 18 or later. No third-party dependencies.

## Usage

```bash
node src/main.js <path-to-project|github-url> [options]
node src/main.js --package|-p <name> --npm|--python|--go|--rust
```

Every ecosystem detected at the project root is resolved and rendered as its own section, in the fixed order **npm → python → go → rust**. Pass any combination of `--npm`, `--python`, `--go`, `--rust` to _filter_ — with no flags all detected ecosystems are included.

```bash
# Auto-detect every ecosystem present
node src/main.js ./my-python-project
node src/main.js ./mixed-repo                      # polyglot: each ecosystem gets its own section
node src/main.js https://github.com/owner/repo

# Restrict to specific ecosystems
node src/main.js ./mixed-repo --npm                # only the npm section
node src/main.js ./mixed-repo --python --go        # python + go sections only

# Search by package name (requires one ecosystem flag)
node src/main.js -p eslint --npm
node src/main.js -p eslint@8.57.0 --npm
node src/main.js -p requests --python
node src/main.js -p "requests>=2.0" --python
node src/main.js -p github.com/gin-gonic/gin --go
node src/main.js -p github.com/gin-gonic/gin@v1.9.1 --go
node src/main.js -p serde --rust
node src/main.js -p tokio@1 --rust
```

**Example output (npm):**

```
Resolving npm dependencies from package-lock.json (142 installed)...

Package     Version   Released     First Release  Releases  Link
------------------------------------------------------------------
vite        5.1.0     2024-02-08   2020-04-25     89        https://www.npmjs.com/package/vite
lodash      4.17.21   2021-02-20   2012-01-13     116       https://www.npmjs.com/package/lodash
eslint      8.57.0    2024-02-24   2013-06-23     312       https://www.npmjs.com/package/eslint
------------------------------------------------------------------
142 packages total
```

**Example output (Python):**

```
Resolving python dependencies from requirements.txt (2 direct)...

Package   Version   Released     First Release  Releases  Link
---------------------------------------------------------------
requests  2.31.0    2023-05-22   2011-02-14     144       https://pypi.org/project/requests/
certifi   2024.2.2  2024-02-02   2011-09-30     29        https://pypi.org/project/certifi/
---------------------------------------------------------------
2 packages total  (2 direct, 0 transitive)
```

**Example output (polyglot — `package.json` + `go.mod`):**

```
Resolving ecosystems: npm, go…

=== npm ===
Package  Version  Released     First Release  Releases  Link
-------------------------------------------------------------
vite     5.1.0    2024-02-08   2020-04-25     89        https://www.npmjs.com/package/vite
…
142 packages total

=== go ===
Package                      Version  Released     Releases  Link
------------------------------------------------------------------
github.com/gin-gonic/gin     v1.9.1   2023-06-01   28        https://pkg.go.dev/github.com/gin-gonic/gin@v1.9.1
…
3 packages total  (2 direct, 1 transitive)
```

Each section is sorted independently by release date (newest first). In the web UI and HTML report, click any column header to re-sort — each table has its own sort state.

## Web UI — package search

When a specific ecosystem is selected (npm, Python, Go, or Rust), the URL field is replaced with a multi-line textarea. Enter one or more package identifiers and click **Analyse**.

**Supported separator formats** — all of these are equivalent:

| Style                           | Example                                    |
| ------------------------------- | ------------------------------------------ |
| One per line                    | `eslint` ↵ `eslint@9`                      |
| Comma-separated                 | `eslint, eslint@9` or `eslint,eslint@9`    |
| Any character flanked by spaces | `eslint \| eslint@9` · `eslint ; eslint@9` |

Characters that are part of package identifiers (`@`, `.`, `-`, `/`, `=`, `>`, `<`, `~`, `!`, `+`) are never treated as separators, so Go module paths (`github.com/gin-gonic/gin`) and Python specifiers (`requests>=2.0,<3`, `uvicorn[standard]`) are always kept intact.

For Python, text after a `#` is ignored, so lines from a `requirements.txt` can be pasted. Entries that cannot be a package name, such as an address or a path, are listed as not found and never sent to PyPI.

Selecting **All** restores the GitHub URL input for full-repository analysis.

## Multi-ecosystem projects

Polyglot repos (e.g. a project with both `package.json` and `go.mod`, or a Python monorepo that also bundles a JS frontend) are resolved **per ecosystem**. Every detected ecosystem produces its own section with its own table, summary, and sort state. Sections always appear in the order **npm → python → go → rust**.

Behaviour per surface:

- **CLI text:** each section is separated by a `=== <ecosystem> ===` header (header omitted when only one ecosystem is present).
- **JSON:** top-level object keyed by ecosystem — see the [JSON output](#json-output) section below.
- **HTML report:** one `<section>` per ecosystem with an independently-sortable table.
- **Web UI:** one block per ecosystem, each block sortable on its own and independently collapsible (click the ecosystem name to hide/show its table — the package count stays visible while collapsed, so you can jump to the next ecosystem without scrolling past a large one).

Errors are isolated per section — if `go.mod` is malformed but `package.json` is fine, only the Go section reports the error and npm still resolves.

With `--deps-dev`, the packages of all ecosystems are checked together, in small batches sent at the same time.

## Flags

| Flag                             | Description                                                                                                                                                                                                                                                                                               |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--npm`                          | Restrict the run to npm sections                                                                                                                                                                                                                                                                          |
| `--python`                       | Restrict the run to Python sections                                                                                                                                                                                                                                                                       |
| `--go`                           | Restrict the run to Go sections                                                                                                                                                                                                                                                                           |
| `--rust`                         | Restrict the run to Rust sections                                                                                                                                                                                                                                                                         |
| `--package <name>` / `-p <name>` | Resolve a single package by name instead of reading dep files. Requires exactly one ecosystem flag. Accepts `name`, `name@version`, PEP 440 specifiers for Python, `module@version` (or `"module version"`) for Go, and Cargo requirements (`crate@^1.2`) for Rust. Transitive dependencies are followed for all four ecosystems. |
| `--include-tests`                | Include dev/test dependencies (npm / Python / Rust `[dev-dependencies]`, Cargo.toml source only)                                                                                                                                                                                                          |
| `--json`                         | Machine-readable JSON output                                                                                                                                                                                                                                                                              |
| `--download-stats` / `--ds`      | Fetch Python download counts from pypistats.org (Python only)                                                                                                                                                                                                                                             |
| `--deps-dev`                     | Opt in to deps.dev security signals — adds the deps.dev column and a red banner for malicious / pulled packages. No key needed; sends package names and versions to `api.deps.dev`. See [deps.dev security signals](#depsdev-security-signals).                                                           |
| `--report[=<file>]`              | Write a self-contained HTML report (default: `depsview-report.html`)                                                                                                                                                                                                                                      |
| `--yes` / `-y`                   | Continue without asking when depsview warns that private package names may be sent to a public registry                                                                                                                                                                                                   |
| `--no-cache`                     | Ask the registries for everything again instead of reusing answers of earlier runs (see [Speed and cache](#speed-and-cache))                                                                                                                                                                              |
| `--debug`                        | Print API errors and warnings to stderr                                                                                                                                                                                                                                                                   |

## npm support

Lock files are always preferred over `package.json`. The priority order is:

1. `package-lock.json` (npm)
2. `pnpm-lock.yaml` (pnpm)
3. `bun.lock` (Bun)
4. `yarn.lock` (Yarn Classic v1 and Yarn Berry v2+)
5. `package.json` (fallback — recursive registry resolution)

### package-lock.json

When a `package-lock.json` is present, depsview reads the complete list of installed packages directly from it — no recursive registry traversal needed. Packages flagged `"dev": true` are excluded unless `--include-tests` is passed.

Supports lockfileVersion 1, 2, and 3.

### pnpm-lock.yaml

When a `pnpm-lock.yaml` is present, depsview reads the flat package list from the `packages:` section.

Supports lockfile versions 5, 6, 9, 12 and 13:

| Version | pnpm | Dev-package detection                                                  |
| ------- | ---- | ---------------------------------------------------------------------- |
| 5       | ≤6   | `dev: true` flag inside each entry                                     |
| 6       | 7/8  | `dev: true` flag inside each entry                                     |
| 9       | 9+   | `devDependencies` across every importer (see workspace handling below) |
| 12      | 12   | same as 9                                                              |
| 13      | 12+  | same as 9, read from `projects`                                        |

**Multi-document lockfiles** — pnpm 10+/11 can write a leading `---` YAML document (the `packageManagerDependencies` environment lockfile) before the main document. Pasted text that starts with `---` is still detected as `pnpm-lock.yaml`, and entries from both documents are merged into one package list.

**Version 13** — pnpm 12 writes it when `lockfile.format` is set to `v13`. The file is JSON with trailing commas instead of YAML, and often follows a YAML document that pins pnpm itself; depsview reads both. The format has no public specification yet, so depsview follows pnpm's own reader.

**Unknown versions** — if a file contains a lockfile version depsview does not know, it lists what it can read and warns that packages may be missing. A version 13 file that is cut off in the middle or damaged gives an error.

**Question before looking packages up** — pnpm usually does not record which registry a package comes from, so depsview asks before it sends package names to npm. See [Private registries](#private-registries).

**depPath parsing (v6/v9)** follows pnpm's own [`@pnpm/deps.path`](https://github.com/pnpm/pnpm/blob/main/deps/path/src/index.ts) algorithm: `indexOf('@', 1)` for the name/version boundary (so npm aliases and `git+ssh://` URLs in the spec don't break splitting) and a backwards paren-counting walk for the outermost peer-deps and `(patch_hash=…)` suffix groups. Keys like `@tanstack/react-query@5.0.0(react@18.0.0)(react-dom@18.0.0)` are stripped correctly even with multiple peer groups, nested parens, or a patch-hash suffix.

**Non-tarball resolutions** — pnpm's `Resolution` union allows variants other than the implicit `TarballResolution`:

| `resolution.type` | Example                                                     | Handling                                                                                                      |
| ----------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| _(absent)_        | `resolution: {tarball: https://registry.npmjs.org/…}`       | Resolved against the public registry                                                                          |
| _(absent)_        | `resolution: {tarball: https://other-host/…}`               | Listed as not checked (ℹ), never sent to `registry.npmjs.org`                                                 |
| `directory`       | `resolution: {directory: packages/local, type: directory}`  | Listed in non-standard sources (⚠)                                                                            |
| `git`             | `resolution: {commit: abc, repo: 'git+ssh://…', type: git}` | Listed in non-standard sources (⚠)                                                                            |
| `binary`          | `resolution: {type: binary, url: …}`                        | Listed in non-standard sources (⚠)                                                                            |
| `custom:…`        | `resolution: {type: custom:foo}`                            | Listed in non-standard sources (⚠)                                                                            |
| any other         | `resolution: {type: variations, …}`                         | Listed in non-standard sources (⚠)                                                                            |

Packages from a named registry (`name@corp:1.2.3`) and tools that pnpm installs (`node@runtime:24.1.0`) are listed there too. Their names are never looked up on `registry.npmjs.org`.

Tarball URLs pointing to anywhere other than `registry.npmjs.org` are dropped before the resolver and surfaced grouped by hostname, so a corporate mirror, an internal CDN, or an attacker-controlled host all show up as ℹ rows for human review rather than being silently resolved. Entries with an explicit `resolution.type` are routed into the stronger ⚠ category to reflect the intentional non-registry source declaration.

**Workspace / monorepo dev classification (v9)** — `importers:` records each `package.json` in the workspace separately. A package name is treated as dev-only **only when** it appears in `devDependencies` of at least one importer **and** never in `dependencies` or `optionalDependencies` of any importer. This avoids a false-positive seen in earlier versions where a name that was prod in one workspace and dev in another was wrongly excluded.

### bun.lock

When a `bun.lock` is present, depsview reads the flat package list from the `packages` object. The text-based `bun.lock` format was introduced in Bun 1.2. The binary `bun.lockb` format (older Bun versions) is not supported.

Each `packages` entry's canonical `value[0]` is classified by Bun's `Resolution.Tag` taxonomy and routed accordingly:

| Variant          | Example `value[0]`              | Handling                                              |
| ---------------- | ------------------------------- | ----------------------------------------------------- |
| npm registry     | `lodash@4.17.21`                | Resolved against the public registry                  |
| workspace        | `my-app@workspace:packages/web` | Silently skipped (monorepo cross-link)                |
| root             | `my-app@root:`                  | Silently skipped (the project itself)                 |
| npm alias        | `my-alias@npm:lodash@4.17.21`   | Resolved as the real package, here `lodash`           |
| file folder      | `pkg@file:./local`              | Listed in non-standard sources (⚠)                    |
| symlink          | `pkg@link:../sibling`           | Listed in non-standard sources (⚠)                    |
| git              | `pkg@git+https://…`             | Listed in non-standard sources (⚠)                    |
| github shorthand | `pkg@github:owner/repo#sha`     | Listed in non-standard sources (⚠)                    |
| tarball URL      | `pkg@https://example.com/p.tgz` | Listed in non-standard sources (⚠)                    |

Format reference: [`src/install/lockfile.zig`](https://github.com/oven-sh/bun/blob/main/src/install/lockfile.zig) in the Bun source.

Dev dependencies are detected from the `devDependencies` field across all `workspaces` entries and excluded unless `--include-tests` is passed. Transitive packages that are pulled in exclusively by dev dependencies cannot be identified from the lock file format and may appear in the output.

### yarn.lock

Both Yarn Classic (v1) and Yarn Berry (v2+) use the same `yarn.lock` filename. The format is auto-detected:

| Format     | Detection                    | Dev filtering             | Private registry detection |
| ---------- | ---------------------------- | ------------------------- | -------------------------- |
| Classic v1 | `# yarn lockfile v1` comment | Not possible — note shown | Yes — via `resolved` address |
| Berry v2+  | `__metadata:` block          | Not possible — note shown | Not possible — see below   |

**Yarn Classic** records addresses at `registry.yarnpkg.com`, Yarn's name for the public npm registry. Packages from any other address, including Git, `http:`, local files and folders, are listed as not checked and never looked up.

**Yarn Berry** does not store registry addresses in the lock file; they are set in `.yarnrc.yml`, which depsview does not read. depsview therefore **asks before it looks the packages up**, because the names of internal packages would be sent to npm. Packages that the file marks as coming from elsewhere (Git, a file, a folder, or a registry address in `__archiveUrl`) are listed as not checked either way. Workspace (`linkType: soft`) and patch entries are skipped; the original package of a patch has an entry of its own.

Because of this exposure risk, Yarn Berry lockfiles trigger a confirmation prompt before any registry lookups happen:

- **CLI:** a ⚠ warning is written to stderr and depsview prompts `Continue anyway? [y/N]`. Press `y` to resolve, anything else to abort. When nobody can answer because input or error output is not a terminal (CI), these packages are not looked up. Other ecosystems still run. The exit code is 1 whenever the lookup was cancelled. Pass `--yes` to continue without the question.
- **Web UI:** a modal dialog appears with the same warning text and **Cancel** / **Continue anyway** buttons. Cancelling skips only the npm section; other detected ecosystems still resolve.

Neither format flags packages as dev-only in the lockfile, so `--include-tests` has no effect on `yarn.lock` parsing.

### package.json fallback

When no lock file is found, depsview reads `package.json` and recursively resolves all transitive dependencies from the npm registry, following each package's `dependencies` field.

Versions are chosen the way npm does it:

- The version tagged `latest` is used when it fits the range, otherwise the highest version that fits. Deprecated versions are avoided where possible.
- One version per package is reused wherever it fits. A second version is listed only where it does not. npm sometimes swaps a version for one that suits more packages; depsview does not, so in rare cases it lists one version more.
- Aliases such as `"my-lodash": "npm:lodash@^4"` are listed under the real package name.

Peer and optional dependencies are not followed.

### Download counts

A **"Downloads/mo"** column is shown for npm packages (npm, pnpm, bun, and yarn projects all use the same resolver). The figure is the last-month download count from the [npm downloads API](https://github.com/npm/registry/blob/main/docs/download-counts.md) (`api.npmjs.org`). It is displayed **always** — no flag is required. Unlike Python's `--download-stats` opt-in, the fetch is cheap: unscoped packages are batched through the bulk endpoint (up to 128 names per request), so an entire tree resolves in a handful of extra calls. When npm limits requests, depsview does not wait long for the counts: they stay empty, with a note in the progress log. `--json` has no progress log; there, a missing count is `null`.

**Scoped packages (`@scope/name`) show `—`, not a count.** npm's bulk endpoint rejects scoped names (`scoped packages are not currently supported in bulk lookups`) and there is no bulk alternative, so counting them would mean one request per package — which rate-limits (429) on large trees. Since a scoped package's individual figure (e.g. `@types/*`, platform binaries like `@esbuild/*`) is rarely a meaningful signal, they are deliberately left blank. Packages that fail to resolve also show `—`. `api.npmjs.org` emits CORS headers, so the web UI fetches the counts directly with no proxy.

### Scoped packages

Scoped package names (e.g. `@babel/core`, `@types/node`) are fully supported throughout.

### devDependencies

Pass `--include-tests` to include `devDependencies` alongside `dependencies`.

### Non-registry specs

Only versions, ranges, tags and `npm:` aliases in `package.json` are looked up. Everything else is listed with a ⚠ warning and its reason, and never looked up: `file:`, `link:`, paths, archives, `git+`, `ssh:`, direct URLs, short forms such as `owner/repo` and `gitlab:owner/repo`, and other registries such as `jsr:`. The same goes for packages that `overrides`, `resolutions` or `pnpm.overrides` take from such a place; overrides in a `pnpm-workspace.yaml` are not read. `workspace:` specs (monorepo cross-links) are silently skipped.

### Private registries

A package from a lock file is only looked up if its source is clearly the public npm registry (`registry.npmjs.org` or `registry.yarnpkg.com`). All others are listed as **not checked**, with their host or the reason, and their names are not sent anywhere.

| Lock file | When the file records no address for a package |
| --- | --- |
| `package-lock.json`, `yarn.lock` (Classic) | Not checked, unless the same name has a public address elsewhere in the file. A package bundled inside another one counts like that one. If the file has no addresses at all (npm's `omit-lockfile-registry-resolved`), depsview asks first |
| `bun.lock` | Looked up: Bun leaves the address empty only for the public registry |
| `pnpm-lock.yaml`, `yarn.lock` (Berry) | These formats cannot tell private names from public ones, so depsview asks first |

npm sometimes leaves out addresses by mistake, which can leave many public packages unchecked. Deleting `node_modules` and `package-lock.json` and running `npm install` again restores them, but can also change versions.

`package.json` cannot tell private names from public ones either. Its packages are looked up without a question, and a note says so. Use a lock file if the project has internal packages.

## Python support

### Supported dependency file formats

| File                   | Format                                                                  | Notes                                                             |
| ---------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `uv.lock`              | uv                                                                      | Exact versions; covers every folder of a workspace                |
| `poetry.lock`          | Poetry 1.x and 2.x                                                      | Exact versions; `pyproject.toml` tells which are direct           |
| `Pipfile.lock`         | Pipenv                                                                  | Exact versions; does not record which package needs which         |
| `pyproject.toml`       | PEP 621 `[project] dependencies` or Poetry `[tool.poetry.dependencies]` | Optional deps excluded                                            |
| `manifest.json`        | Home Assistant integration manifest                                     | Reads `requirements` array                                        |
| `requirements.txt`     | pip requirements format                                                 | Supports `-r` file includes                                       |
| `requirements_all.txt` | pip requirements format                                                 | Same as `requirements.txt`; both are parsed when present          |
| `setup.cfg`            | `[options] install_requires`                                            | `file: requirements.txt` is not followed, and a note says so      |
| `Pipfile`              | Pipenv                                                                  | `[packages]`; `[dev-packages]` with `--include-tests`             |

**Local folders** — the first file found is used, in the order of the table. Only `requirements.txt` and `requirements_all.txt` are read together. If the latter already includes the former with `-r`, each package appears once.

**GitHub repositories** — all files up to two levels deep are read and merged, and the version rules of a package are combined. A lock file replaces the other files in its folder. A damaged file is named in a note. If a download fails, the scan stops with an error.

**Lock files** — packages that only development groups or optional extras need are left out, and a note says how many. A `poetry.lock` from Poetry 1.5 to 1.8 does not mark development packages; without the `pyproject.toml` next to it, for example when pasted, all packages are listed.

### Version constraints

All [PEP 440](https://peps.python.org/pep-0440/) specifiers are supported (`==`, `===`, `>=`, `<=`, `>`, `<`, `!=`, `~=`, wildcards), as are Poetry's `^`, `~`, exact versions and `||`. When there is no lock file, depsview works versions out like uv and pip:

- **All rules count.** A package gets the newest version that fits the rules of every package that needs it. If the newest versions contradict each other, depsview goes back to older ones; in rare cases it goes back further than needed. If it finds no solution within 60 tries, it keeps the project's own rules and names the contradiction in the progress log.
- **Extras** such as `uvicorn[standard]` are followed.
- **Withdrawn (yanked) releases** are only used when a rule names them with `==`.
- **Environment markers** such as `; python_version < "3.11"` do not hide a package: depsview lists what any Python version or system could need. Only rules that apply to the newest Python on Linux decide about versions, so older Pythons may get other versions.
- **Pre-releases** are only used when the project itself names one, such as `>=2.0b1`, or when nothing else fits.
- **Not considered:** the Python version a release requires, the versions in constraint files (`-c`), and uv's `override-dependencies` and `constraint-dependencies`.

### Download statistics

Pass `--download-stats` (or `--ds`) to also fetch monthly download counts from [pypistats.org](https://pypistats.org/). Disabled by default to avoid rate-limit errors on large projects.

### Packages that are not on PyPI

These are never looked up, so their names are not sent to PyPI. If one file of a repository names such a source, this applies to all its files, and to public packages that need a package of the same name. Development groups, extras, test and constraint files count as well. From a damaged file, depsview can only pick out sources written on one line:

- **Git, folder and URL dependencies** are listed as non-standard sources (⚠). This covers `package @ https://…`, `git+…`, `-e folder`, Poetry and Pipenv entries with `git`, `path` or `url`, and `[tool.uv.sources]`. URLs on PyPI's own hosts (`pypi.org`, `files.pythonhosted.org`) are looked up like normal packages.
- **Packages assigned to another index** are skipped and listed as private: Poetry's `source`, Pipenv's and uv's `index`, and any other registry in a lock file.

- **A private index for all packages** (`--index-url`, `--extra-index-url`, `--find-links`, `[[tool.uv.index]]`, `[tool.uv.pip]`, `[[tool.poetry.source]]`, `[[tool.pdm.source]]`, `[[tool.rye.sources]]`, `index_url` in a `setup.cfg`, `[[source]]` in a `Pipfile`) holds back every package that has no source of its own, because nobody can tell which ones come from there. Indexes marked `explicit` do not count, and neither do a few well-known public ones, such as `download.pytorch.org`, `test.pypi.org` and large copies of PyPI. The same applies to entries without an `index` in a `Pipfile.lock`.

An index that is set elsewhere is not seen: in `pip.conf`, `uv.toml`, an environment variable, or a requirements file outside the project. Packages without a stated source are then looked up on PyPI, and a note says so.

## Go support

Lock files are preferred over module files. The priority order is:

1. `go.sum` (Go modules) — full transitive closure with pinned versions
2. `go.mod` (fallback) — direct + `// indirect` requirements only

### go.sum

When `go.sum` is present, depsview reads every module zip-hash entry (the lines without the `/go.mod` suffix) and resolves metadata for each pinned version. `/go.mod`-suffixed lines are ignored because they correspond to modules referenced only by lazy-loading traversal and may not actually be in the build graph.

When both `go.sum` and `go.mod` are present, the matching `go.mod` is read alongside to determine which modules are direct (not `// indirect`, or providing a `tool`) for the footer count.

### go.mod fallback

When only `go.mod` is present, exactly its `require` entries are resolved; nothing is followed recursively. Since Go 1.17 the file lists every module needed for the build. For an older `go.mod`, or one without a `go` directive, a note says that the list may be incomplete. Entries marked `// indirect` are flagged as transitive in the footer; entries without the marker are reported as direct, and so are modules that provide a `tool`.

`module`, `go`, `toolchain`, `exclude`, and `retract` directives are ignored. `replace` directives are parsed: local-path replacements (`=> ./path` or `=> ../path`) are flagged as non-standard sources (⚠), while module-to-module fork redirects are noted informally.

### Metadata

For each module, depsview queries the [Go module proxy](https://proxy.golang.org/):

- `/{module}/@v/{version}.info` for the release date of the pinned version
- `/{module}/@v/list` for the total number of tagged releases
- `/{module}/@v/{version}.mod` for transitive dependency discovery (package search) and, in the web UI, for the links between modules

Package search follows each module's `go.mod`. When that file targets Go 1.17 or later it already lists the module's full dependency set, so its requirements are shown but not expanded further. Older modules are followed recursively, which can take a while for large dependency trees.

Module paths with uppercase letters are encoded per the GOPROXY protocol (e.g. `github.com/BurntSushi/toml` → `github.com/!burnt!sushi/toml`). The "First Release" column is reported as **unknown** for Go modules to avoid one extra request per package; the "Downloads/mo" column does not apply because the proxy does not expose install counts. The `--include-tests` flag has no effect on Go projects — `go.sum` and `go.mod` do not distinguish test-only dependencies.

### Private modules

Modules whose path hostname is not a known public host are **automatically skipped** — they cannot be resolved via `proxy.golang.org`. Public hosts include `github.com`, `golang.org`, `google.golang.org`, `go.uber.org`, and many others. Internal or corporate module paths (e.g. `corp.internal/pkg`) are excluded and listed with their module path, grouped by domain, in the non-standard sources block.

Modules that `replace` takes from a local folder are not looked up either. Private repositories on public hosts, such as `github.com/your-company/tool`, look like public modules in `go.mod` and `go.sum`. They are looked up, and a note says so.

## Rust support

Lock files are preferred over the manifest. The priority order is:

1. `Cargo.lock` — full transitive closure with exact pinned versions
2. `Cargo.toml` (fallback) — declared dependencies, resolved via a recursive crates.io crawl

### Cargo.lock

When `Cargo.lock` is present, depsview reads every `[[package]]` entry and resolves crate metadata directly for each pinned version — no recursive crawl. Workspace members and the project's own crate (entries with no `source` field) are dropped because they are not resolvable on crates.io. Both the legacy git index source (`registry+https://github.com/rust-lang/crates.io-index`) and the sparse index source (`sparse+https://index.crates.io/`, Cargo 1.70+) are recognised as public crates.io packages.

When both `Cargo.lock` and `Cargo.toml` are present, the CLI reads the manifest alongside to determine which crates are direct dependencies for the footer count. The web UI takes this from `Cargo.lock` itself, where development dependencies and those of all workspace members count too, but only the versions the project needs itself. The two numbers can differ.

### Cargo.toml fallback

When only `Cargo.toml` is present, the declared dependencies are resolved recursively against crates.io. `[dependencies]` and `[build-dependencies]` are always included; `[dev-dependencies]` is included only with `--include-tests`. `[target.<cfg>.dependencies]` tables and `[workspace.dependencies]` are honoured. Renamed dependencies (`foo = { package = "real-crate", version = "1" }`) resolve the on-registry crate name from the `package` key, and `workspace = true` inherited entries are skipped (their version lives in the workspace root).

A table for a single crate, such as `[dependencies.serde]`, is read too.

The resolver aims for the same list as the `Cargo.lock` that Cargo would write:

- **Features** — default features are on unless `default-features = false` is set, and optional dependencies are followed once a feature switches them on. All optional dependencies of the project itself are included, as in `Cargo.lock`.
- **Platforms** — dependencies for every platform are included, so a list can contain Windows crates you never build on Linux.
- **Missing features** — when the newest version no longer has a requested feature, an older one that does is chosen.
- **Several versions** — compatible requirements share one version; incompatible ones, such as `rand` 0.7 and 0.9, are listed separately.

Not taken into account: the minimum Rust version (`rust-version`), the crates that `[patch]` and `[replace]` put in place of others, conflicts between crates that link the same native library, and requirements that contradict each other. Where Cargo steps back to older versions of other crates to resolve such a contradiction, depsview lists both versions and warns in the progress log, as it does for requested features that don't exist. Entries of `[workspace.dependencies]` are always listed, even when no crate in the workspace uses them. When a crate can't be loaded, its row shows an error, because the crates it needs are then missing.

When crates.io or its index does not answer, depsview keeps trying for about two minutes and says so in the progress log. Crates that still can't be loaded are listed with an error. Download counts are not worth that wait: after a short second try they are left empty (`null` with `--json`), with a note in the progress log.

Version requirements follow Cargo's SemVer rules — a bare `"1.2.3"` is a **caret** requirement (`^1.2.3`), comma-separated comparators are AND-joined, and `~`, `*`, and wildcard forms are supported.

### Metadata

Versions, release dates, features and dependencies come from [Cargo's index](https://doc.rust-lang.org/cargo/reference/registry-index.html): the CLI reads `index.crates.io`, and the web page reads the [official copy on GitHub](https://github.com/rust-lang/crates.io-index), because `index.crates.io` does not allow requests from web pages.

The "First Release" column is reported for Rust crates. A **"Downloads (90d)"** column is shown for Rust crates from crates.io's `recent_downloads` field (downloads over the last 90 days, not a calendar month). It is displayed **always** — no flag is required, because one request to the [crates.io JSON API](https://crates.io/data-access) returns the counts of up to 50 crates (unlike Python, where `--download-stats` gates an opt-in pypistats call).

### Non-registry and private crates

Dependencies declared in `Cargo.toml` with a `git = …`, `path = …`, `registry = …` or `registry-index = …` key, and crates that `[patch]` or `[replace]` takes from elsewhere, are not looked up. They are flagged as non-registry specs (⚠) in the non-standard sources block. In `Cargo.lock`, crates whose `source` points at a git URL or a non-crates.io registry are **automatically skipped** and listed with their source, grouped by domain, in the non-standard sources block.

## Why is this package here?

In the web UI, click a package to see the shortest path to it from each direct dependency, for example `express@5.3.0 → body-parser@2.4.0 → qs@6.17.2`. This works for package search and every supported file. The links are read from the file or from lookups made during the scan, so opening a row sends no requests.

- `package-lock.json` v1 and Yarn Classic do not mark direct dependencies. Paths there start at packages that nothing else needs, and no direct count is shown.
- If the same version is installed in several places, its copies are treated as one. A path can then combine links from different copies.
- Yarn Berry and `Cargo.lock` do not tell development dependencies apart, so they count as direct.
- In `Cargo.lock`, crates without a source (workspace members and local folders) count as part of the project: what they need is direct.
- `Cargo.lock` lists a link for every feature and platform, also for ones your build does not use.
- Go module files do not contain these links, so the web UI reads the `go.mod` of every listed module, one more request each. Requirements marked `// indirect` are used only for modules that have no other path. `replace` directives do not change these links. If several versions of a module are listed, a requirement leads to the one your `go.mod` uses if known, otherwise to the lowest listed one that satisfies it. If a `go.mod` cannot be loaded or a module was skipped, a note says so.
- `go.sum` alone does not say which modules are direct. From GitHub, the `go.mod` next to it is read too; for pasted `go.sum` content, paths start at modules that nothing else needs.
- The CLI does not show paths.

## Non-standard sources

When any non-standard package sources are detected, a collapsible **non-standard sources** block appears below the dependency table (web UI, HTML report, and CLI). It contains up to three categories:

| Symbol | Category                      | Meaning                                                                                                                                                                                                          |
| ------ | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ⚠ red  | Swapped package               | The entry has a public address, but the address belongs to another package than the name says. See below. |
| ⚠      | Not from a registry           | Explicitly declared in the manifest with a non-registry spec — `file:`, `git+`, direct URL, local `replace`, etc. These are flagged because they bypass the public registry and may introduce supply-chain risk. |
| ℹ      | Not clearly public            | The source is another registry, a host that is not known to be public, or not recorded at all. Grouped by host or reason.                                         |

The block summarises the total count in the collapsed header (e.g. _"3 non-standard sources"_) and expands to show per-package details on click. It is open from the start when it lists a swapped package.

### Swapped packages

A changed lock file can install something else than its names say, for example an entry `lodash` with the address `https://registry.npmjs.org/other/-/other-1.0.0.tgz`. depsview compares the two and reports such an entry instead of listing it as a normal `lodash`:

```
  ⚠ SWAPPED PACKAGES: the lock file installs another package than the name says. Check this before you install:
    lodash  https://registry.npmjs.org/other/-/other-1.0.0.tgz  [address belongs to another package: other]
```

- **Checked:** `package-lock.json`, `yarn.lock`, `bun.lock` and `pnpm-lock.yaml`, where the entry has an address, and the file names in `uv.lock`. Development packages are checked too, even when they are not listed.
- **Aliases** declared with `npm:` are fine. They are looked up under the real name of the package. If an entry installs another package and nothing in the file declares that alias, it is reported, and the real package is still looked up. npm does not write `overrides` to `package-lock.json`, so an alias that only an override in `package.json` declares is reported too.
- **Bundled packages** arrive inside another package and have no address of their own, so they are not reported.
- **Not noticed:**
  - another version of the same package, or changed contents. depsview does not download packages or compare checksums.
  - a declaration that was added to the lock file together with the swap. depsview does not compare the lock file with `package.json`.
  - undeclared aliases in old `package-lock.json` files (version 1), and those that only another package needs in `pnpm-lock.yaml`. These files do not record what was asked for.
  - in `uv.lock`, a file with the right name on another host.
- The exit code stays 0. With `--json`, the report goes to stderr.

## GitHub URL support

Pass a GitHub repository URL instead of a local path:

```bash
node src/main.js https://github.com/owner/repo
node src/main.js https://github.com/owner/repo/tree/main
node src/main.js https://github.com/owner/repo/tree/main/subfolder
```

Ecosystem is auto-detected from the root directory listing. Python projects are traversed up to two levels deep; npm, Go, and Rust projects are read from the specified directory only.

**Authentication:** the GitHub API allows 60 unauthenticated requests/hour. Set `GITHUB_TOKEN` for private repos or to raise the limit to 5 000/hour:

```bash
GITHUB_TOKEN=ghp_... node src/main.js https://github.com/owner/private-repo
```

## Output columns

| Column          | Description                                                                                                                                                                  |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Package         | Package name (links to registry page in web UI)                                                                                                                              |
| Version         | Resolved version                                                                                                                                                             |
| Released        | Age of the resolved version in the web UI (e.g. `12 days ago`, `today`; hover for the exact date) — the CLI and HTML report still print the date                             |
| First Release   | Age of the package's first release in the web UI (same format; hover for the exact date) — the CLI and HTML report still print the date                                      |
| Releases        | Total number of published versions                                                                                                                                           |
| Downloads/mo    | npm: always shown for unscoped packages (last-month count from api.npmjs.org); scoped packages show `—`. Python: only with `--download-stats` (monthly count from pypistats) |
| Downloads (90d) | Rust only, always shown (last-90-days count from crates.io)                                                                                                                  |
| deps.dev        | One short label per package from deps.dev (requires `--deps-dev`): `malicious`, `pulled`, `vulnerable`, `low usage`, `deprecated`, `new`, `unknown`, `ok`                    |
| Link            | Registry page URL (CLI only)                                                                                                                                                 |

### Color coding (CLI)

Date cells use the same scheme in both the `Released` and `First Release` columns:

| Color  | Cell                     | Meaning                        |
| ------ | ------------------------ | ------------------------------ |
| Red    | Released / First Release | 3 days ago or less             |
| Orange | Released / First Release | 7 days ago or less             |
| Yellow | Released / First Release | 30 days ago or less            |
| Red    | deps.dev                 | `malicious`, `pulled`          |
| Orange | deps.dev                 | `vulnerable`, `low usage`      |
| Yellow | deps.dev                 | `deprecated`, `new`, `unknown` |
| Green  | deps.dev                 | `ok`                           |

No color codes are emitted when output is piped or redirected.

### deps.dev security signals

`--deps-dev` (CLI) or the **deps.dev** checkbox (web UI) checks every resolved package version against the [deps.dev GOSSIP findings API](https://blog.deps.dev/gossip/) (`POST https://api.deps.dev/v3alpha/findingsbatch`). It needs no API key and is off by default because it sends the package names and versions to Google's `api.deps.dev`.

Each package gets one label. When several apply, the most severe is shown with a count (e.g. `vulnerable +1`); hover the label in the web UI or the HTML report to see every finding, the deprecation reason, and the recommended version. The label links to the package version on deps.dev.

| Label        | Colour | Meaning                                                                                                            |
| ------------ | ------ | ------------------------------------------------------------------------------------------------------------------ |
| `malicious`  | red    | Listed in the OSSF Malicious Packages database. Do not install.                                                    |
| `pulled`     | red    | This exact version is no longer in the registry — usually removed after a compromise (e.g. `ua-parser-js@0.7.29`). |
| `vulnerable` | orange | Affected by a **critical** vulnerability. Lower-severity advisories are not reported by this API.                  |
| `low usage`  | orange | Very low usage; deps.dev may suggest similarly named popular packages (typosquatting check).                       |
| `deprecated` | yellow | Deprecated by its maintainer; the reason is shown on hover.                                                        |
| `new`        | yellow | Released very recently and still in deps.dev's cooldown window.                                                    |
| `unknown`    | yellow | The package is not known to deps.dev (typo, very new, or a private name).                                          |
| `ok`         | green  | No known issues. **This is not a guarantee** — deps.dev only reports what it knows about.                          |

With deps.dev enabled, every output (terminal table, JSON, HTML report, web UI) lists packages by severity — malicious → pulled → vulnerable → low usage → deprecated → new → unknown → ok, then packages without a label — and by release date within each group in the CLI.

If any package in a section is `malicious` or `pulled`, a red warning naming those packages is shown directly above that section's table (terminal, web UI and HTML report).

Limitations: the endpoint is `v3alpha` and may change; `vulnerable` covers critical advisories only; Go coverage is limited to modules fetched through proxy.golang.org; a failed lookup does not fail the run: affected packages show `-`, and a warning says how many were not checked. A row shows `-` when deps.dev returned nothing for that package or when the package itself failed to resolve.

### JSON output

```bash
node src/main.js <path-or-url> --json
```

Output is a top-level object keyed by ecosystem (always in the fixed order `npm` → `python` → `go` → `rust`). Ecosystems with no detected files are omitted. If a file could not be read or its lookup was cancelled, the ecosystem is missing too and named in `"notChecked"`, for example `"notChecked": ["npm"]`.

```json
{
  "npm": [
    {
      "name": "lodash",
      "version": "4.17.21",
      "released": "2021-02-20",
      "firstReleased": "2012-01-13",
      "releases": 116,
      "link": "https://www.npmjs.com/package/lodash"
    }
  ],
  "go": [
    {
      "name": "github.com/gin-gonic/gin",
      "version": "v1.9.1",
      "released": "2023-06-01",
      "releases": 28,
      "link": "https://pkg.go.dev/github.com/gin-gonic/gin@v1.9.1"
    }
  ]
}
```

Per-ecosystem field rules:

- `firstReleased` is **omitted for Go entries** (the Go module proxy does not expose a cheap first-release timestamp).
- `downloadsLastMonth` is included for **npm entries always** (api.npmjs.org last-month count), for **Rust entries always** (crates.io `recent_downloads`, a last-90-days count), and for **Python entries when `--download-stats` is passed** (pypistats monthly count). The JSON key is shared, but the counting window differs per ecosystem as noted; `null` when unavailable.
- `depsDev` is included on every entry when `--deps-dev` is passed (see below).

When `--deps-dev` is passed, each entry additionally contains:

```json
{
  "depsDev": {
    "label": "vulnerable",
    "labels": ["vulnerable", "deprecated"],
    "color": "orange",
    "severity": 5,
    "details": ["Affected by a critical vulnerability.", "Deprecated: …"],
    "recommended": "1.2.0"
  }
}
```

`labels` is ordered most severe first; `severity` runs from 7 (`malicious`) to 0 (`ok`); `recommended` is deps.dev's suggested version, or `null`. `depsDev` is `null` when deps.dev returned nothing for the package (or the package failed to resolve).

### HTML report

```bash
node src/main.js <path-or-url> --report                 # writes depsview-report.html
node src/main.js <path-or-url> --report=custom-name.html
```

Generates a self-contained HTML file (all CSS inlined, no external dependencies) that replicates the terminal table with a dark theme. The report can be opened directly in a browser, attached to a PR, or shared via email. All flags that affect the terminal table (`--download-stats`, `--deps-dev`) are reflected in the report. The `--report` flag can be combined with `--json` — the JSON goes to stdout and the HTML is written to the file.

Every column header is clickable: click once to sort ascending, click again to toggle descending. The default sort is release date descending (newest first) — or deps.dev severity descending when `--deps-dev` is passed (packages with the same severity are ordered by release date, newest first). String columns (Package, Version) default to ascending on first click; all other columns (dates, counts) default to descending.

## Safe output

Names, versions, addresses and error messages come from files and servers that may not be trustworthy. Before the command line prints them, or writes them to JSON or the HTML report, it replaces control characters, characters that change the text direction and invisible characters with spaces. A crafted name can therefore not clear the terminal, fake a line or reorder text.

## Excluding test dependencies

By default the following are excluded (Python):

- **Test directories** — `test`, `tests`, `testing`, `e2e`, `integration_tests` are not traversed on GitHub.
- **Test requirement files** — `-r` includes matching `test`, `dev`, `lint`, `docs`, `ci` are skipped.
- **Development groups** — `[tool.poetry.dev-dependencies]`, Poetry group sections, `[dependency-groups]` and `[tool.uv] dev-dependencies`, also when read from a lock file.
- **Pipenv dev-packages** — `[dev-packages]` in `Pipfile`.

For npm: `devDependencies` in `package.json` and packages flagged `"dev": true` in the lock file are excluded.

For Go: `go.sum` and `go.mod` do not distinguish test-only dependencies, so no filtering applies and `--include-tests` is a no-op.

Pass `--include-tests` to disable all filtering.

## Web interface

Open the browser UI with the Go server from the repo root:

```bash
npm run prepare   # creates web/src → src symlink (first time only)
go run server.go
# open http://localhost:8080/web/
go run server.go -port 9000   # custom port
go run server.go -dir ./web   # serve a different directory
```

The web UI supports the same GitHub URL formats as the CLI. It links each package to its registry page (npmjs.com, PyPI, pkg.go.dev or crates.io).

**Python download statistics** are only available in the CLI (`--download-stats`), because pypistats.org does not allow requests from browsers.

**npm download counts** — the npm "Downloads/mo" column appears automatically with no checkbox. `api.npmjs.org` emits CORS headers, so the browser fetches the counts directly (bulk lookups for unscoped packages; scoped packages show `—` since npm's bulk endpoint does not support them); no opt-in is needed.

**Rust download counts** — the Rust "Downloads (90d)" column appears automatically with no checkbox. crates.io emits CORS headers and answers many crates in one request, so no opt-in is needed.

### Ecosystem filter

Use the ecosystem buttons (**All**, **npm**, **Python**, **Go**, **Rust**) to restrict analysis to a single ecosystem:

- **All** (default) — auto-detects every ecosystem present in the repository, producing one section per ecosystem.
- **npm / Python / Go / Rust** — skips detection and resolves only the chosen ecosystem, even when files from other ecosystems are present.

### Package name search

When a specific ecosystem is selected, you can type a package name directly instead of a GitHub URL:

| Ecosystem | Example input                                                                                      |
| --------- | -------------------------------------------------------------------------------------------------- |
| npm       | `eslint` · `eslint@8` · `@babel/core@7`                                                            |
| Python    | `requests` · `requests>=2.0,<3` · `uvicorn[standard]==0.30.0`                                       |
| Go        | `github.com/gin-gonic/gin` · `github.com/gin-gonic/gin@v1.9.1` · `golang.org/x/lint/golint@latest` |

Go also accepts lines copied from a `go.mod`, such as `github.com/gin-gonic/gin v1.9.1 // indirect`, one per line. This works in **Paste file** as well: there only the listed modules are looked up, while package search also shows their dependencies. In package search, pasted `go.mod` lines on hosts that are not known to be public are listed as skipped and never sent to `proxy.golang.org`; type `module@version` to look one up anyway.

For Go, tool package paths (e.g. `golang.org/x/lint/golint`) are automatically resolved to their containing module root (`golang.org/x/lint`), mirroring what `go install` does.

For **All**, only GitHub URLs are accepted.

### Paste a file

**Paste file** reads one lock file or manifest. Paste its contents, use **Choose file**, or drop the file anywhere on the page. A known file name such as `Cargo.lock` also selects the matching ecosystem. The file is read in your browser and not uploaded; only the package names and versions found in it are sent out, to the registries and to any optional checks you turned on.

### GitHub token in the web UI

Enter a personal access token in the **GitHub token** field. It is used only for `api.github.com` and never sent elsewhere. Check **Remember in this browser** to persist it in `localStorage`.

### deps.dev security signals in the web UI

Tick **deps.dev** under _Security checks_. The choice is remembered in `localStorage`. The browser calls `api.deps.dev` directly (no key); the request is sent as `text/plain` so it is a CORS "simple request", and `https://api.deps.dev` is in the `connect-src` CSP allowlist in `web/_headers`. If deps.dev does not answer for some or all packages, a message above the results says how many were not checked. When deps.dev signals are shown, results open sorted by deps.dev severity (most severe first), then by release age (newest first) within the same severity; click any column header to re-sort.

### One-click examples

Below the input box, example buttons (`express`, `minimist@0.0.8 (with deps.dev)`, `requests`, `expressjs/express`) fill the matching input mode and start a live run. The `minimist@0.0.8` example enables `deps.dev` for that single run only without changing your checkbox or saved preference.

### Links to a result

After an analysis the search is in the page's address. **Copy link** above the results copies that address. Opening it fills in the form and runs the analysis again, so **the result can differ later**, for example after a new release.

| Link                                        | Search                                                              |
| ------------------------------------------- | ------------------------------------------------------------------- |
| `#npm=express,lodash@4`                     | Package names. Also `#python=`, `#go=` and `#rust=`                 |
| `#repo=owner/repo`                          | A GitHub repository, with all its ecosystems                        |
| `#repo=owner/repo/tree/main/web`            | A branch or tag, and a folder in it                                 |
| `#repo=owner/repo&ecosystem=npm&tests=1`    | Only one ecosystem; `tests=1` includes test and dev dependencies    |

- **The search stays in the browser.** It is in the part of the address after `#`, which browsers do not send to the server. Everyone who gets the link can read it, including the package names in it.
- **No link** is offered for pasted files, for a repository while a GitHub token is entered (it may be private), for Go modules skipped as possibly private, for anything that looks like a GitHub token, for package addresses and aliases, and for more than 50 packages or 2,000 characters. The page says why.
- **Links are checked before they run.** Only plain package names, versions and GitHub repositories are accepted. Anything else shows an error and nothing is looked up.
- **A repository link never uses your GitHub token**, even if one is saved. Otherwise a stranger's link could look up the package names of your private repositories. Press **Analyse** to run the search with the token.
- **A link does not turn on deps.dev.** Your own setting applies. Questions about possibly private names appear as usual.

### Security headers

`web/_headers` sets a deny-by-default Content-Security-Policy with Trusted Types, cross-origin isolation and a Permissions-Policy that turns off every browser feature the page does not use. Because of Trusted Types, code loaded by the web UI must not assign strings to `innerHTML` or similar; use `textContent` and DOM methods. Unknown addresses return `404.html` with status 404, and `/.well-known/security.txt` says how to report a vulnerability. Renew its `Expires` date before 1 December 2027.

## Speed and cache

The CLI keeps public registry answers in `~/.cache/depsview` (or `$XDG_CACHE_HOME/depsview`), so scanning the same packages again needs few or no requests. Answers are reused for ten minutes, or longer when the registry allows it, and then checked with the registry again. A version published in the last 15 minutes or so can therefore be missing: pass `--no-cache` to ask for everything again.

- What can never change, such as the date of a Go module version, is kept for 30 days. Download counts from npm and crates.io are kept for six hours, and Go version lists for one hour.
- Failed lookups, packages that were not found, deps.dev findings and answers from GitHub are never kept.
- Only your user can read the files. They are deleted after 30 days without an update, and deleting the folder is always safe.

The web page does not use this cache.

## Debug mode

```bash
node src/main.js <path-or-url> --debug
```

Debug lines are prefixed with `[debug]` and always go to stderr so they don't interfere with `--json` or piped output.

## Running tests

```bash
npm test
```

## Roadmap / TODO

Planned features (not yet implemented).

- [ ] **Tarball diff viewer (`--diff <pkg> <v1> <v2>`).** Console diff of two published npm tarballs (what actually changed in the code between versions). Iteration 1: console-only but browser-safe core, public npm only, npm-only (`.tgz`), single package (no transitive-tree diff). Zero-dependency (`DecompressionStream` gunzip + hand-rolled tar reader + Myers diff).
