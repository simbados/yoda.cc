# brewview

Resolves and displays the full transitive dependency tree of a Homebrew formula. For each package it shows the resolved version, last updated date, and annual install count. All data is fetched live in the browser — no local Homebrew installation required.

Built with [Claude Code](https://claude.ai/code).

**Data sources:** [formulae.brew.sh](https://formulae.brew.sh/) for formula metadata and install analytics, [api.github.com](https://docs.github.com/en/rest) for formula last-updated dates.

## Usage

Open the web UI, enter a formula name (e.g. `ffmpeg`, `wget`, `openssl@3`), and click **Analyse** — or click one of the example buttons (`jq`, `wget`, `ripgrep, fd`) below the input to run a live lookup immediately.

Optionally check **Include build dependencies** to include packages that are only required at build time.

## Links to a result

After an analysis the search is in the page's address, for example `#formula=ripgrep,fd`. **Copy link** above the results copies that address. Opening it fills in the form and runs the analysis again, so **the result can differ later**, for example after a new release. `&build=1` at the end includes build dependencies.

- **The search stays in the browser.** It is in the part of the address after `#`, which browsers do not send to the server. Everyone who gets the link can read it.
- **A GitHub token never gets into a link.**
- **Links are checked before they run.** Only formula and cask names are accepted, at most 50 names and 2,000 characters. Anything else shows an error and nothing is looked up. For such searches the page offers no link and says why.

## How it works

1. **BFS resolution** — starting from the root formula, brewview fetches each formula's metadata from the Homebrew API and walks the dependency graph breadth-first. Runtime and recommended dependencies are always included; build dependencies are included when the checkbox is checked. System libraries (`uses_from_macos`) are excluded.

2. **Parallel date fetch** — once the full dependency tree is resolved, brewview queries the GitHub commits API for each formula's Ruby source file in homebrew-core to determine when it was last released. It takes the most recent commit where BrewTestBot — Homebrew's CI account, which only commits release activity (version bumps and bottle publishing), never human style/audit edits — is either the author or the committer. This keeps the "Updated" date tied to real releases. One page of recent commits is fetched per formula and scanned client-side (the API cannot OR author/committer server-side); all requests fire concurrently to minimise latency.

## Output columns

| Column        | Description                                                                                    |
| ------------- | ---------------------------------------------------------------------------------------------- |
| Package       | Formula name (links to formulae.brew.sh)                                                       |
| Version       | Current stable version                                                                         |
| Updated       | Age of the most recent BrewTestBot commit (author or committer) to the formula — last release — shown as days ago (e.g. `12 days ago`, `today`); hover for the exact date |
| Installs/year | Total installs over the past 365 days (all versions combined)                                  |

### Color coding

| Color  | Column  | Meaning                                   |
| ------ | ------- | ----------------------------------------- |
| Red    | Updated | Formula updated within the last 7 days    |
| Yellow | Updated | Formula updated within the last 8–30 days |

Click any column header to sort by that column. Clicking an active header toggles between ascending and descending. Null values always sort to the bottom.

## Result summary

The summary line above the table shows:

- **Total** — all packages in the resolved tree
- **Root** — the formula you searched for (depth 0)
- **Direct** — packages listed as a direct dependency of the root (depth 1)
- **Transitive** — packages pulled in by a dependency of a dependency (depth 2+)

## Rate limits

The GitHub commits API allows 60 unauthenticated requests per hour. Large dependency trees (e.g. `ffmpeg`) may exhaust this limit; affected packages will simply show no updated date rather than failing. A formula with no BrewTestBot commit in its 100 most recent commits (e.g. a recently-renamed formula) also shows no date.

## Running tests

```bash
npm test
```
