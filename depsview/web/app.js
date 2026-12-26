/**
 * Browser entry point for depsview.
 * Wires the HTML form to the dependency-resolution pipeline and renders one
 * section per detected ecosystem. All HTTP calls go directly from the browser to
 * the GitHub API, the package registries and, when turned on, deps.dev. There is
 * no server-side component.
 *
 * Ecosystem auto-detection: after the GitHub root directory is listed, every
 * ecosystem whose dependency files are present produces its own section. The
 * fixed render order is npm → python → go → rust.
 *
 * Pure utility functions are exported for testing with the Node.js test runner
 * without a DOM. DOM-manipulation code runs only when `document` is available.
 */

import { createPathFinder, graphFromResults, packageId } from "./src/util/dependencyPaths.js";
import { groupByDomain } from "./src/output/nonStandardSources.js";
import { NPM_LOCK_FILENAMES } from "./src/npm/lockFilenames.js";
import { PYTHON_FILENAMES } from "./src/python/filenames.js";

/**
 * Loads a lazy local ES module and converts browser chunk-fetch failures
 * (such as an open tab left across a JS deployment) into an actionable message.
 * @template T
 * @param {() => Promise<T>} loader - zero-arg wrapper around a static-string `import()`
 * @returns {Promise<T>}
 */
export async function importLocal(loader) {
  try {
    return await loader();
  } catch (err) {
    if (err instanceof TypeError) {
      throw new Error(
        "Could not load app module — a newer version may have been deployed. Reload the page and try again.",
        { cause: err },
      );
    }
    throw err;
  }
}

/** Registry hostnames allowed in rendered package links. */
const ALLOWED_REGISTRY_HOSTS = new Set(["www.npmjs.com", "pypi.org", "pkg.go.dev", "crates.io"]);

/**
 * Validates that a package URL uses HTTPS on an expected public registry host.
 * Returns a safe fallback URL (or "#" if no fallback name is given) otherwise.
 * @param {string|null|undefined} rawLink - candidate package URL
 * @param {string} [fallbackName] - package name used for a PyPI fallback when rawLink is absent
 * @returns {string}
 */
export function safePackageLink(rawLink, fallbackName) {
  if (typeof rawLink === "string" && rawLink) {
    try {
      const parsed = new URL(rawLink);
      if (parsed.protocol === "https:" && ALLOWED_REGISTRY_HOSTS.has(parsed.hostname)) {
        return parsed.href;
      }
    } catch {
      return "#";
    }
    return "#";
  }
  return fallbackName ? `https://pypi.org/project/${encodeURIComponent(fallbackName)}/` : "#";
}

/** Fixed rendering order for ecosystem sections. */
export const ECOSYSTEM_ORDER = ["npm", "python", "go", "rust"];

/**
 * One-click example presets shown below the input so first-time visitors can
 * inspect a live dependency tree without hunting for a repo or lock file.
 */
const EXAMPLE_PRESETS = Object.freeze({
  "express-npm": Object.freeze({
    mode: "packages",
    ecosystem: "npm",
    value: "express",
    depsDev: false,
  }),
  "minimist-vuln": Object.freeze({
    mode: "packages",
    ecosystem: "npm",
    value: "minimist@0.0.8",
    depsDev: true,
  }),
  "requests-pypi": Object.freeze({
    mode: "packages",
    ecosystem: "python",
    value: "requests",
    depsDev: false,
  }),
  "express-repo": Object.freeze({
    mode: "github",
    ecosystem: "all",
    value: "https://github.com/expressjs/express",
    depsDev: false,
  }),
});

/**
 * Returns a fresh copy of a named one-click example preset, or null if unknown.
 * @param {string} id - value from a button's `data-example` attribute
 * @returns {{ mode: 'github'|'packages', ecosystem: 'all'|'npm'|'python'|'go'|'rust', value: string, depsDev: boolean }|null}
 */
export function getExamplePreset(id) {
  const preset = Object.hasOwn(EXAMPLE_PRESETS, id) ? EXAMPLE_PRESETS[id] : null;
  return preset ? { ...preset } : null;
}

/**
 * Maps the internal ecosystem identifier to the PURL type used for deps.dev lookups.
 * Go modules use 'golang', Python packages use 'pypi', Rust crates use 'cargo'.
 */
const ECOSYSTEM_PURL_TYPE = { npm: "npm", python: "pypi", go: "golang", rust: "cargo" };

/** Maps a deps.dev label colour band to an existing CSS colour class (shared/style.css). */
const DEPSDEV_CLASS = {
  red: "score-bad",
  orange: "age-orange",
  yellow: "score-warn",
  green: "score-good",
};

/** Most lines kept in the progress log. */
const MAX_PROGRESS_LINES = 200;

/** Paths shown at once in an opened row. */
const PATHS_SHOWN = 5;
const PATHS_PER_CLICK = 50;

/** Steps shown at each end of a very long path. */
const PATH_END_STEPS = 15;

/** Packages named in an opened row before the rest is only counted. */
const DEPENDENTS_NAMED = 8;

/** Columns whose cells and header are right-aligned so digits line up. */
const NUMERIC_COLUMNS = new Set([
  "releaseDate",
  "firstReleaseDate",
  "releaseCount",
  "downloadsLastMonth",
]);

// ── Pure utility functions (exported for testing) ─────────────────────────────

/**
 * Formats an integer with locale-aware thousand separators (e.g. 1234 → "1,234").
 * Returns "–" when the value is null or undefined.
 * @param {number|null|undefined} n
 * @returns {string}
 */
export function formatNumber(n) {
  if (n == null) return "–";
  return n.toLocaleString();
}

/**
 * Returns the number of whole days elapsed between today and an ISO date string.
 * Returns Infinity for "unknown" or unparseable dates so those entries sort last.
 * @param {string|null|undefined} dateStr
 * @returns {number}
 */
export function daysSince(dateStr) {
  if (!dateStr || dateStr === "unknown") return Infinity;
  const ms = Date.now() - new Date(dateStr).getTime();
  if (isNaN(ms)) return Infinity;
  return Math.floor(ms / 86_400_000);
}

/**
 * Formats an ISO date string as a relative age in days.
 * Examples: today → "today", yesterday → "1 day ago", 12 days → "12 days ago".
 * Returns the fallback when the date is missing or unparseable.
 * @param {string|null|undefined} dateStr
 * @param {string} fallback - text to show when no age can be computed
 * @returns {string}
 */
export function formatDaysAgo(dateStr, fallback) {
  const days = daysSince(dateStr);
  if (!Number.isFinite(days)) return fallback;
  if (days <= 0) return "today";
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

/**
 * Compares two release-date strings so that newer dates come first and
 * missing/"unknown" dates come last. Used as a tie-breaker.
 * Examples: ("2024-05-01", "2023-01-01") → negative; (null, "2023-01-01") → positive.
 * @param {string|null|undefined} a
 * @param {string|null|undefined} b
 * @returns {number} negative if a sorts first, positive if b does, 0 if equal
 */
function compareReleaseDateDesc(a, b) {
  const aUnk = !a || a === "unknown";
  const bUnk = !b || b === "unknown";
  if (aUnk && bUnk) return 0;
  if (aUnk) return 1;
  if (bUnk) return -1;
  return b.localeCompare(a);
}

/**
 * Sorts a Map of resolved dependency results by an arbitrary column.
 * "unknown" date strings and null numeric values always sink to the bottom
 * regardless of direction. String columns use localeCompare; date columns compare
 * ISO-8601 strings lexicographically; numeric columns compare by value.
 * All sorts use name as a tiebreaker; deps.dev severity ties are first broken by
 * release date, newest first.
 * @param {Map<string, object>} resultsMap
 * @param {'name'|'version'|'releaseDate'|'firstReleaseDate'|'releaseCount'|'downloadsLastMonth'|'depsDevSeverity'} column
 * @param {'asc'|'desc'} direction
 * @returns {Array<object>}
 */
export function sortResultsBy(resultsMap, column, direction) {
  const sign = direction === "asc" ? 1 : -1;
  const isDate = column === "releaseDate" || column === "firstReleaseDate";
  const isNum =
    column === "releaseCount" ||
    column === "downloadsLastMonth" ||
    column === "depsDevSeverity";

  return [...resultsMap.values()].sort((a, b) => {
    const aVal = a[column] ?? (isDate ? "unknown" : null);
    const bVal = b[column] ?? (isDate ? "unknown" : null);

    if (isDate) {
      const aUnk = aVal === "unknown";
      const bUnk = bVal === "unknown";
      if (aUnk && bUnk) return a.name.localeCompare(b.name);
      if (aUnk) return 1;
      if (bUnk) return -1;
      const cmp = aVal.localeCompare(bVal);
      return cmp !== 0 ? sign * cmp : a.name.localeCompare(b.name);
    }

    if (isNum) {
      const aNull = aVal == null;
      const bNull = bVal == null;
      if (aNull && bNull) return a.name.localeCompare(b.name);
      if (aNull) return 1;
      if (bNull) return -1;
      const cmp = aVal - bVal;
      if (cmp !== 0) return sign * cmp;
      // deps.dev severity ties: newest release first (regardless of direction),
      // unknown dates last, then name.
      if (column === "depsDevSeverity") {
        const byRelease = compareReleaseDateDesc(a.releaseDate, b.releaseDate);
        if (byRelease !== 0) return byRelease;
      }
      return a.name.localeCompare(b.name);
    }

    const cmp = String(aVal ?? "").localeCompare(String(bVal ?? ""));
    return cmp !== 0 ? sign * cmp : 0;
  });
}

/**
 * Sorts a Map of resolved dependency results by release date, newest first.
 * "unknown" dates sink to the bottom, sorted alphabetically among themselves.
 * Does not mutate the input Map.
 * @param {Map<string, object>} resultsMap
 * @returns {Array<object>}
 */
export function sortResults(resultsMap) {
  return sortResultsBy(resultsMap, "releaseDate", "desc");
}

/**
 * Flattens the successfully resolved packages of every settled ecosystem entry into
 * the `{ name, version, ecosystem }` list expected by the deps.dev
 * client (`ecosystem` is the PURL type). Failed sections, unknown ecosystems and
 * packages with a resolution error are skipped. Does not mutate the input.
 *
 * Example:
 *   collectEnrichmentPackages([
 *     { ok: true, section: { ecosystem: "go", results: new Map([["x", { name: "github.com/a/b", version: "v1.0.0" }]]) } },
 *     { ok: false, ecosystem: "npm", error: "boom" },
 *   ])
 *   → [{ name: "github.com/a/b", version: "v1.0.0", ecosystem: "golang" }]
 *
 * @param {Array<{ ok: boolean, section?: { ecosystem: string, results: Map<string, object> } }>} settled
 * @returns {Array<{ name: string, version: string, ecosystem: 'npm'|'pypi'|'golang'|'cargo' }>}
 */
export function collectEnrichmentPackages(settled) {
  const all = [];
  for (const entry of settled) {
    if (!entry.ok) continue;
    const purlType = ECOSYSTEM_PURL_TYPE[entry.section.ecosystem];
    if (!purlType) continue;
    for (const pkg of entry.section.results.values()) {
      if (!pkg.error) all.push({ name: pkg.name, version: pkg.version, ecosystem: purlType });
    }
  }
  return all;
}

/**
 * Returns the set of ecosystems whose dependency files appear in a directory listing.
 * @param {Array<{ name: string, type: string }>} listing
 * @returns {Set<'npm'|'python'|'go'|'rust'>}
 */
export function detectEcosystems(listing) {
  const names = new Set(listing.map((e) => e.name));
  const found = new Set();
  if ([...NPM_LOCK_FILENAMES].some((f) => names.has(f)) || names.has("package.json"))
    found.add("npm");
  if (names.has("go.sum") || names.has("go.mod")) found.add("go");
  if (names.has("Cargo.lock") || names.has("Cargo.toml")) found.add("rust");
  if (PYTHON_FILENAMES.some((f) => names.has(f)))
    found.add("python");
  return found;
}

/**
 * Returns the ecosystem a dependency file belongs to, judged by its name alone.
 * @param {string} filename - e.g. "Cargo.lock"
 * @returns {'npm'|'python'|'go'|'rust'|null} null when the name is not a known dependency file
 */
export function ecosystemForFilename(filename) {
  const [ecosystem = null] = detectEcosystems([{ name: filename, type: "file" }]);
  return ecosystem;
}

/**
 * Legacy single-ecosystem detection retained for backwards compatibility with
 * older tests. Returns the first detected ecosystem in priority order
 * (npm → go → python) or null when none are found.
 * @param {Array<{ name: string, type: string }>} listing
 * @returns {'npm'|'go'|'python'|null}
 */
export function detectEcosystem(listing) {
  const set = detectEcosystems(listing);
  if (set.has("npm")) return "npm";
  if (set.has("go")) return "go";
  if (set.has("rust")) return "rust";
  if (set.has("python")) return "python";
  return null;
}

// ── DOM helpers ───────────────────────────────────────────────────────────────

/**
 * Appends a `<td>` cell with text content to a row and returns it.
 * Uses textContent to prevent XSS from API-sourced package names.
 * @param {HTMLTableRowElement} row
 * @param {string} text
 * @returns {HTMLTableCellElement}
 */
function addCell(row, text) {
  const td = row.insertCell();
  td.textContent = text;
  return td;
}

/**
 * Describes in one line how a package got into the project.
 *
 * Example: { kind: "direct", starts: ["express@5.3.0"], dependents: ["send@1.2.1"] }
 *   → "Needed by 1 package: send@1.2.1. Brought in by 1 direct dependency."
 *
 * @param {string} id - package id
 * @param {{ kind: 'direct'|'dev'|'top', starts: string[], dependents: string[] }} found - result of a path lookup
 * @returns {string}
 */
export function describePaths(id, found) {
  const count = (n, one, many) => `${formatNumber(n)} ${n === 1 ? one : many}`;
  const total = found.dependents.length;
  const named = found.dependents.slice(0, DEPENDENTS_NAMED).join(", ");
  const rest = total - DEPENDENTS_NAMED;
  const needed = total
    ? `Needed by ${count(total, "package", "packages")}: ${named}${rest > 0 ? ` and ${formatNumber(rest)} more` : ""}.`
    : "";
  if (found.kind === "top") {
    if (found.starts.includes(id))
      return "No other listed package needs it, so it is probably a direct dependency.";
    if (found.starts.length === 0)
      return `${needed} These packages only need each other, so there is no path to show.`;
    return `${needed} This file does not mark direct dependencies, so paths start at packages nothing else needs.`;
  }
  const label = found.kind === "dev" ? "development dependency" : "direct dependency";
  const labels = found.kind === "dev" ? "development dependencies" : "direct dependencies";
  const isStart = found.starts.includes(id);
  const others = found.starts.length - (isStart ? 1 : 0);
  return [
    isStart ? `${label[0].toUpperCase()}${label.slice(1)}.` : "",
    needed,
    others ? `${isStart ? "Also brought" : "Brought"} in by ${count(others, label, labels)}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Shortens a very long path by replacing its middle with a count.
 * Example with 2 steps per end: ["a", "b", "c", "d", "e"] → ["a", "b", "… 1 more …", "d", "e"]
 * @param {string[]} path
 * @param {number} [ends] - steps to keep at each end
 * @returns {string[]}
 */
export function shortenPath(path, ends = PATH_END_STEPS) {
  const left = path.length - 2 * ends;
  if (left <= 0) return path;
  return [...path.slice(0, ends), `… ${formatNumber(left)} more …`, ...path.slice(-ends)];
}

/**
 * Creates the content of an opened row: a summary line and the shortest path from
 * each direct dependency. Long lists are shown step by step.
 * @param {string} id - package id
 * @param {object|null} found - result of a path lookup, null when no path is known
 * @returns {HTMLDivElement}
 */
function createPathDetails(id, found) {
  const box = document.createElement("div");
  box.className = "paths";
  const summary = document.createElement("p");
  summary.textContent = found
    ? describePaths(id, found)
    : "No path from a direct dependency was found.";
  box.appendChild(summary);
  if (!found) return box;

  const starts = found.starts.filter((start) => start !== id);
  const list = document.createElement("ol");
  const more = document.createElement("button");
  more.type = "button";
  more.className = "paths-more";

  const show = (count) => {
    const shown = list.children.length;
    for (const start of starts.slice(shown, shown + count)) {
      const item = document.createElement("li");
      shortenPath(found.pathFrom(start)).forEach((step, i, path) => {
        if (i > 0) item.append(" → ");
        const name = document.createElement(i === path.length - 1 ? "strong" : "span");
        name.textContent = step;
        item.appendChild(name);
      });
      list.appendChild(item);
    }
    const left = starts.length - list.children.length;
    more.hidden = left === 0;
    more.textContent = `Show ${formatNumber(Math.min(left, PATHS_PER_CLICK))} more`;
    return list.children[shown];
  };
  more.addEventListener("click", () => {
    const firstNew = show(PATHS_PER_CLICK);
    // The button disappears with the last paths, so keep the keyboard position.
    if (more.hidden) {
      firstNew.tabIndex = -1;
      firstNew.focus();
    }
  });

  if (starts.length) {
    show(PATHS_SHOWN);
    box.append(list, more);
  }
  return box;
}

/**
 * Creates the button that opens a package's paths.
 * @param {string} id - package id
 * @returns {HTMLButtonElement}
 */
function createPathToggle(id) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "path-toggle";
  button.setAttribute("aria-expanded", "false");
  button.setAttribute("aria-label", `Why is ${id} here?`);
  return button;
}

/**
 * Lets table rows be opened to show dependency paths. A click anywhere in the row
 * works, except on links and while text is being selected.
 * @param {HTMLTableSectionElement} tbody
 * @param {Map<HTMLTableRowElement, object>} packagesByRow
 * @param {{ find: (id: string) => object|null }} pathFinder
 * @returns {void}
 */
function enablePathRows(tbody, packagesByRow, pathFinder) {
  tbody.addEventListener("click", (event) => {
    const row = event.target.closest("tr");
    const pkg = packagesByRow.get(row);
    if (!pkg || event.target.closest("a")) return;
    const toggle = row.querySelector(".path-toggle");
    if (event.target !== toggle && String(window.getSelection())) return;

    const isOpen = toggle.getAttribute("aria-expanded") === "true";
    toggle.setAttribute("aria-expanded", String(!isOpen));
    if (isOpen) {
      row.nextElementSibling.remove();
      return;
    }
    const id = packageId(pkg.name, pkg.version);
    const detailRow = document.createElement("tr");
    detailRow.className = "row-paths";
    const cell = detailRow.insertCell();
    cell.colSpan = [...row.cells].reduce((sum, c) => sum + c.colSpan, 0);
    cell.appendChild(createPathDetails(id, pathFinder.find(id)));
    row.after(detailRow);
  });
}

/**
 * Renders one ecosystem section (heading + summary + sortable table) into the
 * given container. Returns the section element so the caller can attach
 * per-section sort handlers.
 *
 * When `cfg.showHeader` is true (multiple ecosystems detected), the section is
 * a native `<details open>` element with the ecosystem name + package count as
 * its `<summary>`, so each ecosystem can be collapsed independently without
 * hiding the count. With a single ecosystem there is nothing to collapse, so
 * the section renders as a plain `<section>` unchanged.
 *
 * Column visibility:
 *   - First Release: shown unless `ecosystem === 'go'`.
 *   - Releases:      always shown.
 *
 * @param {HTMLElement} container
 * @param {object}      cfg
 * @param {'npm'|'python'|'go'|'rust'} cfg.ecosystem
 * @param {boolean}     cfg.showHeader        - render as a collapsible <details> with a name+count summary
 * @param {Array<object>} cfg.sorted          - already-sorted rows from sortResultsBy
 * @param {number}      cfg.directCount       - 0 when unknown (lock-file resolution)
 * @param {string|null} cfg.source            - dependency file name
 * @param {string|null} cfg.note              - informational note (e.g. pnpm-lock v9)
 * @param {boolean}     [cfg.hasNonStandard]  - when true, skipped packages are listed below the table
 * @param {string|null} cfg.sortCol           - current sort column for sort indicators
 * @param {string|null} cfg.sortDir           - 'asc' or 'desc'
 * @param {boolean}     [cfg.showDownloads]    - when true, render a downloads column (label depends on ecosystem)
 * @param {boolean}     [cfg.showDepsDev]      - when true, render the deps.dev label column and, if any
 *                                               package is malicious or pulled, a red banner above the table
 * @param {object|null}  [cfg.pathFinder]      - from createPathFinder; when set, rows open to show paths
 * @returns {HTMLElement} the section element
 */
function renderSection(container, cfg) {
  const total = cfg.sorted.length;
  let summaryText;
  if (cfg.directCount > 0) {
    const transitiveCount = total - cfg.directCount;
    summaryText = `${total} package${total !== 1 ? "s" : ""} total (${cfg.directCount} direct, ${transitiveCount} transitive)`;
  } else {
    summaryText = `${total} package${total !== 1 ? "s" : ""} total`;
  }

  let sectionEl;
  if (cfg.showHeader) {
    // A <details> element so each ecosystem section can be collapsed
    // independently — the summary line (name + package count) stays visible
    // when collapsed, everything else is hidden natively by the browser.
    sectionEl = document.createElement("details");
    sectionEl.className = "result-section eco-section";
    sectionEl.open = true;
    sectionEl.dataset.ecosystem = cfg.ecosystem;

    const summaryEl = document.createElement("summary");
    summaryEl.className = "eco-summary";
    const titleEl = document.createElement("span");
    titleEl.className = "section-title";
    titleEl.textContent = cfg.ecosystem;
    const summary = document.createElement("span");
    summary.className = "summary";
    summary.textContent = summaryText;
    summaryEl.append(titleEl, summary);
    sectionEl.appendChild(summaryEl);
  } else {
    sectionEl = document.createElement("section");
    sectionEl.className = "result-section";
    sectionEl.dataset.ecosystem = cfg.ecosystem;

    const summary = document.createElement("p");
    summary.className = "summary";
    summary.textContent = summaryText;
    sectionEl.appendChild(summary);
  }

  if (cfg.source) {
    const sourceEl = document.createElement("p");
    sourceEl.className = "source-files";
    sourceEl.textContent = `Files: ${cfg.source}`;
    sectionEl.appendChild(sourceEl);
  }

  for (const noteText of [
    cfg.note,
    cfg.privateCount > 0
      ? `${cfg.privateCount} private package${cfg.privateCount === 1 ? "" : "s"} skipped (not on public registry).`
      : null,
  ].filter(Boolean)) {
    const noteEl = document.createElement("p");
    noteEl.className = "note note-warning";
    noteEl.textContent = noteText;
    sectionEl.appendChild(noteEl);
  }

  if (cfg.showDepsDev && cfg.depsDevSignals) {
    for (const line of cfg.depsDevSignals.depsDevBannerLines(cfg.sorted)) {
      const bannerEl = document.createElement("p");
      bannerEl.className = "note note-danger";
      bannerEl.setAttribute("role", "alert");
      bannerEl.textContent = line;
      sectionEl.appendChild(bannerEl);
    }
  }

  if (total > 0) {
    const hintEl = document.createElement("p");
    hintEl.className = "source-files";
    if (cfg.pathFinder) hintEl.textContent = "Click a package to see why it is here.";
    else hintEl.textContent = "The links between packages could not be read from this file.";
    sectionEl.appendChild(hintEl);
  }

  if (total === 0) {
    const msg = document.createElement("p");
    msg.textContent = cfg.hasNonStandard
      ? "None of the packages can be looked up. They are listed under non-standard sources."
      : "No dependencies found.";
    sectionEl.appendChild(msg);
    container.appendChild(sectionEl);
    return sectionEl;
  }

  const showFirst = cfg.ecosystem !== "go";

  const table = document.createElement("table");
  const thead = table.createTHead();
  const headerRow = thead.insertRow();
  const COL_DEFS = [
    ["Package", "name"],
    ["Version", "version"],
    ["Released", "releaseDate"],
  ];
  if (showFirst) COL_DEFS.push(["First Release", "firstReleaseDate"]);
  COL_DEFS.push(["Releases", "releaseCount"]);
  if (cfg.showDownloads)
    COL_DEFS.push([
      cfg.ecosystem === "rust" ? "Downloads (90d)" : "Downloads/mo",
      "downloadsLastMonth",
    ]);
  if (cfg.showDepsDev) COL_DEFS.push(["deps.dev", "depsDevSeverity"]);

  for (const [label, col] of COL_DEFS) {
    const th = document.createElement("th");
    th.textContent = label;
    th.dataset.col = col;
    if (NUMERIC_COLUMNS.has(col)) th.classList.add("num");
    if (col === cfg.sortCol) th.classList.add(`th-sort-${cfg.sortDir}`);
    headerRow.appendChild(th);
  }

  const tbody = table.createTBody();
  const packagesByRow = new Map();
  for (const pkg of cfg.sorted) {
    const tr = tbody.insertRow();

    const nameTd = tr.insertCell();
    const a = document.createElement("a");
    a.href = safePackageLink(pkg.link, pkg.name);
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = pkg.name;
    if (cfg.pathFinder) {
      nameTd.appendChild(createPathToggle(packageId(pkg.name, pkg.version)));
      packagesByRow.set(tr, pkg);
      tr.classList.add("has-paths");
    }
    nameTd.appendChild(a);

    if (pkg.error) {
      tr.classList.add("row-error");
      const td = addCell(tr, pkg.version ?? "error");
      td.colSpan = COL_DEFS.length - 1;
      td.title = pkg.error;
      continue;
    }

    addCell(tr, pkg.version).className = "version";

    const relCell = addCell(tr, formatDaysAgo(pkg.releaseDate, "unknown"));
    if (pkg.releaseDate) relCell.title = pkg.releaseDate;
    const relAge = daysSince(pkg.releaseDate);
    if (relAge <= 3) relCell.className = "age-new";
    else if (relAge <= 7) relCell.className = "age-orange";
    else if (relAge <= 30) relCell.className = "age-fresh";

    if (showFirst) {
      const firstCell = addCell(tr, formatDaysAgo(pkg.firstReleaseDate, "unknown"));
      if (pkg.firstReleaseDate) firstCell.title = pkg.firstReleaseDate;
      const firstAge = daysSince(pkg.firstReleaseDate);
      if (firstAge <= 3) firstCell.className = "age-new";
      else if (firstAge <= 7) firstCell.className = "age-orange";
      else if (firstAge <= 30) firstCell.className = "age-fresh";
    }

    addCell(tr, formatNumber(pkg.releaseCount ?? 0));
    if (cfg.showDownloads) addCell(tr, formatNumber(pkg.downloadsLastMonth));
    if (cfg.showDepsDev && cfg.depsDevSignals) {
      // Label text, tooltip and link are set via DOM properties only — the tooltip
      // carries registry-controlled text (deprecation reasons, alternative names).
      const ddCell = document.createElement("td");
      const dd = pkg.depsDev ?? null;
      const text = cfg.depsDevSignals.depsDevCellText(dd, "–");
      const url = dd
        ? cfg.depsDevSignals.depsDevPackageUrl(cfg.ecosystem, pkg.name, pkg.version)
        : null;
      if (url) {
        const ddLink = document.createElement("a");
        ddLink.href = url;
        ddLink.target = "_blank";
        ddLink.rel = "noopener noreferrer";
        ddLink.textContent = text;
        ddLink.className = DEPSDEV_CLASS[dd.color] ?? "";
        ddCell.appendChild(ddLink);
      } else {
        ddCell.textContent = text;
      }
      const tooltip = cfg.depsDevSignals.depsDevTooltip(dd);
      if (tooltip) ddCell.title = tooltip;
      tr.appendChild(ddCell);
    }

    COL_DEFS.forEach(([, col], i) => {
      if (NUMERIC_COLUMNS.has(col)) tr.cells[i].classList.add("num");
    });
  }

  if (cfg.pathFinder) enablePathRows(tbody, packagesByRow, cfg.pathFinder);

  const tableWrapper = document.createElement("div");
  tableWrapper.className = "table-scroll";
  tableWrapper.appendChild(table);
  sectionEl.appendChild(tableWrapper);
  container.appendChild(sectionEl);
  return sectionEl;
}

/**
 * Appends a collapsible non-standard sources `<details>` block to `sectionEl`.
 * Uses `groupByDomain` from the shared nonStandardSources module for data processing.
 * All dynamic text is set via `textContent` (never innerHTML) — no XSS risk.
 * Does nothing when both arrays are empty.
 * @param {HTMLElement} sectionEl
 * @param {Array<{ name: string, spec: string, reason: string }>} dangerousDeps
 * @param {Array<{ name: string, url: string }>}                  privatePkgs
 */
function appendNonStandardSources(sectionEl, dangerousDeps, privatePkgs) {
  if (!dangerousDeps.length && !privatePkgs.length) return;

  const total = dangerousDeps.length + privatePkgs.length;
  const details = document.createElement("details");
  details.className = "nonstd";

  const summary = document.createElement("summary");
  summary.textContent = `${total} non-standard source${total !== 1 ? "s" : ""}`;
  details.appendChild(summary);

  const body = document.createElement("div");
  body.className = "nonstd-body";

  const addRow = (className, text) => {
    const p = document.createElement("p");
    p.className = className;
    p.textContent = text;
    body.appendChild(p);
  };

  if (dangerousDeps.length) {
    addRow("nonstd-warn", "⚠ Non-registry dependency specs (declared in manifest):");
    for (const { name, spec, reason } of dangerousDeps) {
      addRow("nonstd-warn nonstd-indent", `${name} — ${spec}  (${reason})`);
    }
  }

  if (privatePkgs.length) {
    addRow("nonstd-info", "ℹ Non-public registry packages (skipped from resolution):");
    for (const [domain, names] of groupByDomain(privatePkgs)) {
      addRow("nonstd-info nonstd-indent", `${domain}: ${names.join(", ")}`);
    }
  }

  details.appendChild(body);
  sectionEl.appendChild(details);
}

/**
 * Renders one section into an error banner. Used when a single ecosystem's
 * parse / resolve threw — the other sections still render normally.
 * @param {HTMLElement} container
 * @param {'npm'|'python'|'go'|'rust'} ecosystem
 * @param {string} message
 * @param {boolean} showHeader
 */
function renderSectionError(container, ecosystem, message, showHeader) {
  const sectionEl = document.createElement("section");
  sectionEl.className = "result-section";
  if (showHeader) {
    const h2 = document.createElement("h2");
    h2.className = "section-title";
    h2.textContent = ecosystem;
    sectionEl.appendChild(h2);
  }
  const errorEl = document.createElement("p");
  errorEl.className = "note note-warning";
  errorEl.textContent = `[${ecosystem}] ${message}`;
  sectionEl.appendChild(errorEl);
  container.appendChild(sectionEl);
}

/**
 * Shows a modal dialog with a ⚠ warning and waits for the user to confirm or cancel.
 * Returns true when the user clicks "Continue", false on cancel or backdrop-dismiss.
 *
 * Uses the native <dialog> element. The dialog is created lazily, appended to the
 * document body, and removed after the user responds. All content is set via
 * textContent — never innerHTML — to keep registry-sourced strings XSS-safe.
 *
 * @param {string} warning - the warning text
 * @returns {Promise<boolean>}
 */
function showWarningDialog(warning) {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "warning-dialog";

    const h = document.createElement("h2");
    h.textContent = "⚠ Warning";

    const p = document.createElement("p");
    p.textContent = warning;

    const actions = document.createElement("div");
    actions.className = "warning-dialog-actions";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "Cancel";
    cancelBtn.className = "btn-secondary";

    const continueBtn = document.createElement("button");
    continueBtn.type = "button";
    continueBtn.textContent = "Continue anyway";
    continueBtn.className = "btn-warning";

    let answered = false;
    function finish(value) {
      if (answered) return;
      answered = true;
      dialog.close();
      dialog.remove();
      resolve(value);
    }

    cancelBtn.addEventListener("click", () => finish(false));
    continueBtn.addEventListener("click", () => finish(true));
    dialog.addEventListener("cancel", () => finish(false));

    actions.append(cancelBtn, continueBtn);
    dialog.append(h, p, actions);
    document.body.appendChild(dialog);
    dialog.showModal();
  });
}

// ── Per-ecosystem parse + resolve (browser side) ──────────────────────────────

/**
 * Runs the parse → resolve pipeline for one ecosystem.
 * Supports three modes:
 *   - GitHub mode (default): parses dependency files from a GitHub ref.
 *   - Package mode (opts.packageInputs set): skips GitHub I/O and resolves one
 *     or more packages by name using entries from parseMultiPackageInput.
 *   - Pasted-text mode (opts.pastedSection set): skips GitHub I/O and uses a
 *     precomputed { deps, source, note, warning, privateCount, privatePkgs,
 *     dangerousDeps } produced by parsePastedDependencies.
 *
 * Returns the section's data needed to render it: deps, resolved results,
 * direct dep names, source filename, and any note.
 *
 * @param {'npm'|'python'|'go'|'rust'} ecosystem
 * @param {object|null} githubRef
 * @param {{ includeTests: boolean, onProgress: (msg: string) => void, packageInputs?: Array<{ name: string, version: string|null }>, skippedPkgs?: Array<{ name: string, url: string }>, pastedSection?: object }} opts
 * @returns {Promise<object>}
 */
async function resolveEcosystem(ecosystem, githubRef, opts) {
  const {
    includeTests,
    onProgress,
    packageInputs,
    skippedPkgs = [],
    pastedSection,
  } = opts;

  let deps,
    source,
    note = null,
    warning = null,
    privateCount = 0,
    privatePkgs = [],
    dangerousDeps = [],
    graph = null;
  if (pastedSection) {
    ({ deps, source, note, warning, privateCount, privatePkgs, dangerousDeps, graph } =
      pastedSection);
    if (warning) {
      const confirmed = await showWarningDialog(warning);
      if (!confirmed) return null;
    }
    if (privateCount > 0)
      onProgress(
        `[${ecosystem}] Skipped ${privateCount} private package${privateCount === 1 ? "" : "s"} (not on public registry).\n`,
      );
  } else if (packageInputs) {
    source = "package search";
    privatePkgs = skippedPkgs;
    privateCount = skippedPkgs.length;
    deps = packageInputs.map((p) =>
      ecosystem === "go"
        ? { name: p.name, version: p.version }
        : { name: p.name, versionSpec: p.version, ...(p.extras && { extras: p.extras }) },
    );
  } else if (ecosystem === "npm") {
    const { parseGithubNpmDependencies } = await importLocal(() => import("./src/github/parser.js"));
    ({ deps, source, note, warning, privateCount, privatePkgs, dangerousDeps, graph } =
      await parseGithubNpmDependencies(githubRef, { includeTests }));
    if (warning) {
      const confirmed = await showWarningDialog(warning);
      if (!confirmed) return null;
    }
    if (privateCount > 0)
      onProgress(
        `[npm] Skipped ${privateCount} private package${privateCount === 1 ? "" : "s"} (not on public registry).\n`,
      );
  } else if (ecosystem === "go") {
    const { parseGithubGoDependencies } = await importLocal(() => import("./src/github/parser.js"));
    ({ deps, source, note, privateCount, privatePkgs, dangerousDeps } =
      await parseGithubGoDependencies(githubRef));
    if (privateCount > 0)
      onProgress(
        `[go] Skipped ${privateCount} private module${privateCount === 1 ? "" : "s"} (not on public module proxy).\n`,
      );
  } else if (ecosystem === "rust") {
    const { parseGithubRustDependencies } = await importLocal(() => import("./src/github/parser.js"));
    ({ deps, source, privateCount, privatePkgs, dangerousDeps, graph } =
      await parseGithubRustDependencies(githubRef));
    if (privateCount > 0)
      onProgress(
        `[rust] Skipped ${privateCount} private crate${privateCount === 1 ? "" : "s"} (not on crates.io).\n`,
      );
  } else {
    const { parseGithubDependencies } = await importLocal(() => import("./src/github/parser.js"));
    ({ deps, source, note, privateCount, privatePkgs, dangerousDeps } =
      await parseGithubDependencies(githubRef, { includeTests }));
    if (privateCount > 0)
      onProgress(
        `[python] Skipped ${privateCount} private package${privateCount === 1 ? "" : "s"} (not on PyPI).\n`,
      );
  }

  const isLockFile =
    NPM_LOCK_FILENAMES.has(source) || source === "go.sum" || source === "Cargo.lock";
  // A Python scan can combine several files, so its packages tell whether they are locked.
  const isInstalledList = isLockFile || (ecosystem === "python" && deps.some((d) => d.version));
  onProgress(
    `[${ecosystem}] Found ${deps.length} ${isInstalledList ? "installed" : "direct"} dep${deps.length === 1 ? "" : "s"} in ${source}. Resolving…\n`,
  );

  let results;
  let linkGoModules = null;
  if (ecosystem === "npm") {
    const { resolveDependencies: resolveNpm } = await importLocal(() => import("./src/npm/depResolver.js"));
    results = await resolveNpm(deps, { onProgress: (msg) => onProgress(`[npm] ${msg}\n`) });
  } else if (ecosystem === "go") {
    const [{ resolveDependencies: resolveGo }, goGraphMod] = await Promise.all([
      importLocal(() => import("./src/go/depResolver.js")),
      importLocal(() => import("./src/go/moduleGraph.js")),
    ]);
    linkGoModules = goGraphMod.linkGoModules;
    results = await resolveGo(deps, {
      onProgress: (msg) => onProgress(`[go] ${msg}\n`),
      // go.mod / go.sum already list the modules to show; only package search expands them.
      followTransitive: source === "package search",
      withRequirements: true,
    });
  } else if (ecosystem === "rust") {
    const { resolveDependencies: resolveRust } = await importLocal(() => import("./src/rust/depResolver.js"));
    results = await resolveRust(deps, { onProgress: (msg) => onProgress(`[rust] ${msg}\n`) });
  } else {
    const { resolveDependencies } = await importLocal(() => import("./src/python/depResolver.js"));
    results = await resolveDependencies(deps, {
      onProgress: (msg) => onProgress(`[python] ${msg}\n`),
      heldBack: [...dangerousDeps, ...privatePkgs].map((d) => d.name),
    });
  }

  // Lock files bring their own graph, or null when the links cannot be read. Otherwise the
  // resolver reports the links and which packages are direct. The direct count is 0 when
  // the source does not tell, as for a go.sum without its go.mod.
  if (ecosystem === "go") {
    const knowsDirect = source !== "go.sum" || deps.some((d) => d.indirect !== undefined);
    const modules = [...results.values()];
    const requirements = new Map(
      modules.map((r) => [packageId(r.name, r.version), r.requirements]),
    );
    const selected = new Map(deps.filter((d) => d.selected).map((d) => [d.name, d.version]));
    graph = linkGoModules(modules, requirements, { knowsDirect, selected });
    const unread = modules.filter((r) => !r.requirements).length;
    if (unread > 0) {
      const unreadNote = `The go.mod of ${unread} ${unread === 1 ? "module" : "modules"} could not be loaded, so some paths may be missing.`;
      note = [note, unreadNote].filter(Boolean).join(" ");
    }
    if (privateCount > 0) {
      const skippedNote = "Paths through skipped modules are not shown.";
      note = [note, skippedNote].filter(Boolean).join(" ");
    }
  } else if (!isLockFile) {
    graph = graphFromResults(results);
    // Some Python lock files do not record links or direct packages.
    const rows = [...results.values()];
    if (rows.some((r) => !r.dependencies && !r.error)) graph = null;
    else if (rows.some((r) => r.direct === undefined)) graph = { ...graph, direct: null };
  }
  const directCount = [...results.values()].filter((r) =>
    graph?.direct?.has(packageId(r.name, r.version)),
  ).length;

  return {
    ecosystem,
    deps,
    results,
    directCount,
    source,
    note,
    privateCount,
    privatePkgs,
    dangerousDeps,
    pathFinder: graph ? createPathFinder(graph) : null,
  };
}

// ── Browser initialisation ────────────────────────────────────────────────────

if (typeof document !== "undefined") {
  const form = document.getElementById("form");
  const urlInput = document.getElementById("url-input");
  const urlRow = document.getElementById("url-row");
  const pkgInput = document.getElementById("pkg-input");
  const pkgRow = document.getElementById("pkg-row");
  const pkgSubmitBtn = document.getElementById("pkg-submit-btn");
  const pasteInput = document.getElementById("paste-input");
  const pasteRow = document.getElementById("paste-row");
  const pasteSubmitBtn = document.getElementById("paste-submit-btn");
  const pasteFileInput = document.getElementById("paste-file");
  const pasteFileName = document.getElementById("paste-file-name");
  const ecoAllOption = document.getElementById("eco-all-option");
  const tokenInput = document.getElementById("token-input");
  const rememberTokenCb = document.getElementById("remember-token");
  const storageNote = document.getElementById("storage-note");
  const depsDevEnableCb = document.getElementById("depsdev-enable");
  const includeTestsCb = document.getElementById("include-tests");
  const submitBtn = document.getElementById("submit-btn");
  const errorDiv = document.getElementById("error");
  const progressDiv = document.getElementById("progress");
  const resultsDiv = document.getElementById("results");
  const outputPane = document.getElementById("output");

  const TOKEN_STORAGE_KEY = "depsview.github_token";
  const DEPSDEV_ENABLED_STORAGE_KEY = "depsview.depsdev_enabled";

  /** Textarea placeholder text per ecosystem. */
  const PKG_PLACEHOLDERS = {
    npm: "eslint, eslint@9, @babel/core  or  https://github.com/owner/repo",
    python: "requests, flask>=2.0, django==4.2  or  https://github.com/owner/repo",
    go: "github.com/gin-gonic/gin, github.com/go-chi/chi  or  https://github.com/owner/repo",
    rust: "serde, tokio@1, clap@^4.5  or  https://github.com/owner/repo",
  };

  /**
   * Shows the row matching the current input source + ecosystem combination:
   *   - 'github' + 'all' ecosystem  → the dedicated GitHub URL row (url-row).
   *   - 'github' or 'packages' + a specific ecosystem → the shared textarea
   *     (pkg-row), which accepts either a GitHub URL or package name(s) —
   *     unchanged from the original single-picker behaviour.
   *   - 'paste' → the paste textarea (paste-row); the ecosystem picker's
   *     'All' option is unavailable in this mode (one paste is one file, so
   *     the ecosystem must be picked to know which formats to check against).
   */
  function applyRowVisibility() {
    const mode = form.elements["input-source"].value;
    const eco = form.elements["ecosystem"].value;

    urlRow.hidden = !(mode === "github" && eco === "all");
    pkgRow.hidden = !(mode !== "paste" && eco !== "all");
    pasteRow.hidden = mode !== "paste";

    if (eco !== "all") pkgInput.placeholder = PKG_PLACEHOLDERS[eco] ?? "";
  }

  /**
   * Applies input-source changes ('github' / 'packages' / 'paste'). Package
   * search and paste modes always require one specific ecosystem (there is no
   * meaningful 'All' for a single package list or a single pasted file), so
   * the 'All' radio is hidden in those modes and the selection is bumped to
   * 'npm' if it was previously 'all'.
   * @param {string} mode - selected input-source value
   */
  function applyInputSource(mode) {
    ecoAllOption.hidden = mode !== "github";
    const ecoRadios = form.elements["ecosystem"];
    if (mode !== "github" && ecoRadios.value === "all") {
      ecoRadios.value = "npm";
    }
    applyRowVisibility();
  }

  document.querySelectorAll('[name="ecosystem"]').forEach((radio) => {
    radio.addEventListener("change", () => applyRowVisibility());
  });
  document.querySelectorAll('[name="input-source"]').forEach((radio) => {
    radio.addEventListener("change", () => applyInputSource(radio.value));
  });

  // Apply the initial state (page load with 'github' input source + 'all' ecosystem pre-selected).
  applyInputSource(form.elements["input-source"].value);

  /** Enables deps.dev for a single example submission without altering the user's checkbox or saved choice. */
  let oneShotDepsDev = false;

  // One-click examples: fill the matching input, opt into deps.dev for this run
  // only when the preset explicitly advertises it, and submit.
  document.querySelectorAll("[data-example]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (submitBtn.disabled) return;
      const preset = getExamplePreset(btn.dataset.example);
      if (!preset) return;
      form.elements["input-source"].value = preset.mode;
      applyInputSource(preset.mode);
      form.elements["ecosystem"].value = preset.ecosystem;
      applyRowVisibility();
      if (preset.mode === "github" && preset.ecosystem === "all") {
        urlInput.value = preset.value;
      } else {
        pkgInput.value = preset.value;
      }
      oneShotDepsDev = preset.depsDev;
      form.requestSubmit();
    });
  });

  /** Enables or disables all three submit buttons together. */
  function setSubmitting(disabled) {
    submitBtn.disabled = disabled;
    pkgSubmitBtn.disabled = disabled;
    pasteSubmitBtn.disabled = disabled;
  }

  function syncStorageNote() {
    storageNote.hidden = !rememberTokenCb.checked;
  }

  const savedToken = localStorage.getItem(TOKEN_STORAGE_KEY);
  if (savedToken) {
    tokenInput.value = savedToken;
    rememberTokenCb.checked = true;
    syncStorageNote();
  }

  rememberTokenCb.addEventListener("change", () => {
    syncStorageNote();
    if (rememberTokenCb.checked) {
      const token = tokenInput.value.trim();
      if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  });

  // Socket.dev support was removed: delete any API key an earlier version saved.
  for (const key of ["depsview.socket_key", "depsview.socket_org", "depsview.socket_enabled"]) {
    localStorage.removeItem(key);
  }

  // deps.dev signals are opt-in; the decision is remembered across visits.
  depsDevEnableCb.checked = localStorage.getItem(DEPSDEV_ENABLED_STORAGE_KEY) === "1";
  depsDevEnableCb.addEventListener("change", () => {
    if (depsDevEnableCb.checked) localStorage.setItem(DEPSDEV_ENABLED_STORAGE_KEY, "1");
    else localStorage.removeItem(DEPSDEV_ENABLED_STORAGE_KEY);
  });

  /** Lines currently in the progress log, newest last. */
  let progressLines = [];
  let progressFrame = null;

  /**
   * Adds text to the progress log. The page is updated at most once per frame and
   * shows only the newest lines, so that thousands of packages do not freeze it.
   * @param {string} text - one or more lines, each ending in a newline
   * @returns {void}
   */
  function appendProgress(text) {
    progressDiv.hidden = false;
    progressLines = [...progressLines, ...text.split("\n").filter(Boolean)].slice(-MAX_PROGRESS_LINES);
    progressFrame ??= requestAnimationFrame(() => {
      progressFrame = null;
      progressDiv.textContent = progressLines.join("\n");
      progressDiv.scrollTop = progressDiv.scrollHeight;
    });
  }

  /**
   * Empties and hides the progress log.
   * @returns {void}
   */
  function clearProgress() {
    progressLines = [];
    progressDiv.hidden = true;
    progressDiv.textContent = "";
  }

  /**
   * Brings the start of the output, which sits below the form, into view.
   * @returns {void}
   */
  function showOutput() {
    outputPane.scrollIntoView({ block: "start" });
  }

  function showError(message) {
    errorDiv.textContent = message;
    errorDiv.hidden = false;
  }

  /**
   * Loads a chosen or dropped file into the paste field and, when its name is a
   * known dependency file, selects the matching ecosystem. The file is only read
   * locally.
   * @param {File} file
   * @returns {Promise<void>}
   */
  async function loadPasteFile(file) {
    errorDiv.hidden = true;
    try {
      pasteInput.value = await file.text();
    } catch (err) {
      showError(`Could not read ${file.name}: ${err.message}`);
      showOutput();
      return;
    }
    pasteInput.scrollTop = 0;
    pasteFileName.textContent = file.name;
    const ecosystem = ecosystemForFilename(file.name);
    if (ecosystem) {
      form.elements["ecosystem"].value = ecosystem;
      applyRowVisibility();
    }
  }

  pasteFileInput.addEventListener("change", async () => {
    const [file] = pasteFileInput.files;
    if (file) await loadPasteFile(file);
    // Cleared so that choosing the same file again fires another change event.
    pasteFileInput.value = "";
  });
  pasteInput.addEventListener("input", () => {
    pasteFileName.textContent = "";
  });
  // Handled on the whole page: a file dropped next to the field would otherwise
  // replace the page and lose everything typed so far.
  document.addEventListener("dragover", (e) => {
    if (pasteRow.hidden || !e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    pasteRow.classList.add("drop-target");
  });
  document.addEventListener("dragleave", (e) => {
    // relatedTarget is null only when the pointer leaves the window.
    if (!e.relatedTarget) pasteRow.classList.remove("drop-target");
  });
  document.addEventListener("drop", async (e) => {
    pasteRow.classList.remove("drop-target");
    if (pasteRow.hidden || !e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    const [file] = e.dataTransfer.files;
    if (file) await loadPasteFile(file);
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();

    errorDiv.hidden = true;
    errorDiv.textContent = "";
    clearProgress();
    resultsDiv.hidden = true;
    resultsDiv.replaceChildren();

    const token = tokenInput.value.trim();
    const includeTests = includeTestsCb.checked;
    const ecosystemFilter = form.elements["ecosystem"].value;
    const inputSource = form.elements["input-source"].value;

    if (rememberTokenCb.checked && token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }

    const depsDevActive = depsDevEnableCb.checked || oneShotDepsDev;
    oneShotDepsDev = false;

    setSubmitting(true);
    showOutput();

    try {
      let ecosystems;
      let githubRef = null;
      let packageInputs = null;
      let skippedPkgs = [];
      let pastedSection = null;

      if (inputSource === "paste") {
        // Pasted-text mode: detect the format within the selected ecosystem
        // and parse it directly — no GitHub/network I/O for the file itself.
        const rawText = pasteInput.value.trim();
        if (!rawText) {
          showError("Paste some dependency-file content.");
          setSubmitting(false);
          return;
        }

        let parsed;
        try {
          const { parsePastedDependencies } = await importLocal(() =>
            import("./src/pastedDepsParser.js"),
          );
          parsed = await parsePastedDependencies(rawText, ecosystemFilter, { includeTests });
        } catch (err) {
          showError(err.message);
          setSubmitting(false);
          return;
        }
        ecosystems = new Set([ecosystemFilter]);
        pastedSection = parsed;
        appendProgress(`Pasted content detected as ${parsed.source}. Resolving…\n`);
      } else if (ecosystemFilter === "all") {
        // GitHub repo mode: analyse all ecosystems detected in the repository.
        const url = urlInput.value.trim();
        if (!url) {
          showError("Enter a GitHub repository URL.");
          setSubmitting(false);
          return;
        }

        const [{ parseGithubUrl }, { listDirectory, setGithubToken }] = await Promise.all([
          importLocal(() => import("./src/github/url.js")),
          importLocal(() => import("./src/github/client.js")),
        ]);
        setGithubToken(token || null);

        try {
          githubRef = parseGithubUrl(url);
        } catch (err) {
          showError(err.message);
          setSubmitting(false);
          return;
        }

        appendProgress("Detecting ecosystems…\n");
        const listing = await listDirectory(
          githubRef.owner,
          githubRef.repo,
          githubRef.subpath,
          githubRef.ref,
        );
        ecosystems = detectEcosystems(listing ?? []);
        // Fall back to 'python' so the depth-2 traversal still gets a chance
        // (covers HA-style nested manifest.json layouts).
        if (ecosystems.size === 0) ecosystems = new Set(["python"]);
        const detectedOrdered = ECOSYSTEM_ORDER.filter((eco) => ecosystems.has(eco));
        appendProgress(`Detected: ${detectedOrdered.join(", ")}. Resolving…\n`);
      } else {
        const rawText = pkgInput.value.trim();
        if (!rawText) {
          showError("Enter at least one package name or a GitHub URL.");
          setSubmitting(false);
          return;
        }

        if (/^https?:\/\//i.test(rawText)) {
          // GitHub repo mode with a specific ecosystem filter.
          const [{ parseGithubUrl }, { setGithubToken }] = await Promise.all([
            importLocal(() => import("./src/github/url.js")),
            importLocal(() => import("./src/github/client.js")),
          ]);
          setGithubToken(token || null);
          try {
            githubRef = parseGithubUrl(rawText);
          } catch (err) {
            showError(err.message);
            setSubmitting(false);
            return;
          }
          ecosystems = new Set([ecosystemFilter]);
          appendProgress(`Using: ${ecosystemFilter}. Resolving…\n`);
        } else {
          // Package search mode: one or more package names.
          const { parseMultiPackageInput, parseGoPackageSearch } = await importLocal(() =>
            import("./src/multiPackageParser.js"),
          );
          if (ecosystemFilter === "go") {
            // Private modules in pasted go.mod lines are listed, never looked up.
            ({ packages: packageInputs, privatePkgs: skippedPkgs } = parseGoPackageSearch(rawText));
          } else {
            packageInputs = parseMultiPackageInput(rawText, ecosystemFilter);
          }
          if (packageInputs.length === 0 && skippedPkgs.length === 0) {
            showError("Enter at least one package name.");
            setSubmitting(false);
            return;
          }
          ecosystems = new Set([ecosystemFilter]);
          const names = packageInputs.map((p) => p.name).join(", ");
          appendProgress(
            `Resolving ${packageInputs.length} ${ecosystemFilter} package${packageInputs.length === 1 ? "" : "s"}: ${names}…\n`,
          );
        }
      }

      const ordered = ECOSYSTEM_ORDER.filter((eco) => ecosystems.has(eco));

      // Parse + resolve every ecosystem in parallel. Each section captures its
      // own error so a failure in one does not abort the others.
      const settled = await Promise.all(
        ordered.map((eco) =>
          resolveEcosystem(eco, githubRef, {
            includeTests,
            onProgress: appendProgress,
            packageInputs,
            skippedPkgs,
            pastedSection,
          })
            .then((section) =>
              section ? { ok: true, section } : { ok: false, ecosystem: eco, error: null },
            )
            .catch((err) => ({ ok: false, ecosystem: eco, error: err.message })),
        ),
      );

      progressDiv.hidden = true;

      // deps.dev findings (opt-in, keyless): one batched call for every ecosystem.
      let showDepsDev = false;
      let depsDevSignals = null;
      if (depsDevActive) {
        const allPkgs = collectEnrichmentPackages(settled);
        if (allPkgs.length > 0) {
          appendProgress("Checking packages against deps.dev…\n");
          progressDiv.hidden = false;
          const [{ countUnchecked, fetchDepsDevFindings }, signalsMod, { scoreKey }] =
            await Promise.all([
              importLocal(() => import("./src/depsdev/client.js")),
              importLocal(() => import("./src/depsdev/signals.js")),
              importLocal(() => import("./src/util/scoreKey.js")),
            ]);
          depsDevSignals = signalsMod;
          const findings = await fetchDepsDevFindings(allPkgs);
          progressDiv.hidden = true;

          if (findings.size > 0) {
            showDepsDev = true;
            for (const entry of settled) {
              if (!entry.ok) continue;
              const purlType = ECOSYSTEM_PURL_TYPE[entry.section.ecosystem];
              if (!purlType) continue;
              for (const pkg of entry.section.results.values()) {
                if (pkg.error) continue;
                const dd = signalsMod.classifyFindings(
                  findings.get(scoreKey(purlType, pkg.name, pkg.version)),
                  pkg.version,
                );
                pkg.depsDev = dd;
                pkg.depsDevSeverity = dd ? dd.severity : null;
              }
            }
          }
          // A failed check must not look like a check that found nothing.
          const unchecked = countUnchecked(allPkgs, findings);
          if (unchecked > 0) {
            showError(
              `deps.dev lookup failed for ${unchecked} of ${allPkgs.length} packages. They were not checked for known problems.`,
            );
          }
        }
      }

      const showHeader = ordered.length >= 2;

      // Each section keeps its own sort state in its own closure.
      for (const entry of settled) {
        if (!entry.ok) {
          if (entry.error) renderSectionError(resultsDiv, entry.ecosystem, entry.error, showHeader);
          else {
            // entry.error === null means the user cancelled the warning dialog.
            const message = "Not checked: looking up these packages was cancelled.";
            renderSectionError(resultsDiv, entry.ecosystem, message, showHeader);
          }
          continue;
        }

        const section = entry.section;
        // Default sort: deps.dev severity (most severe first) when that column is
        // shown, otherwise newest release first.
        let sortCol = showDepsDev ? "depsDevSeverity" : "releaseDate";
        let sortDir = "desc";
        // The element rendered last time. Kept as a direct reference because the
        // section is a <section> (single ecosystem) or a <details> (several), so a
        // tag-based selector missed the <details> case and stacked duplicate
        // sections at the bottom on every re-sort.
        let renderedEl = null;

        function rerender() {
          // Tear down the existing section element if it exists, then redraw.
          // renderSection() always appends at the end of resultsDiv, so without
          // restoring the original position a re-sort would bump this section
          // after every ecosystem that hasn't been re-rendered yet.
          const prior = renderedEl;
          const priorNextSibling = prior ? prior.nextSibling : null;
          if (prior) prior.remove();

          const sortedRows = sortResultsBy(section.results, sortCol, sortDir);
          const sectionEl = renderSection(resultsDiv, {
            ecosystem: section.ecosystem,
            showHeader,
            sorted: sortedRows,
            directCount: section.directCount,
            source: section.source,
            note: section.note,
            privateCount: section.privateCount ?? 0,
            hasNonStandard: Boolean(section.dangerousDeps?.length || section.privatePkgs?.length),
            sortCol,
            sortDir,
            showDownloads: section.ecosystem === "rust" || section.ecosystem === "npm",
            showDepsDev,
            depsDevSignals,
            pathFinder: section.pathFinder,
          });
          if (priorNextSibling) resultsDiv.insertBefore(sectionEl, priorNextSibling);
          renderedEl = sectionEl;
          appendNonStandardSources(
            sectionEl,
            section.dangerousDeps ?? [],
            section.privatePkgs ?? [],
          );

          sectionEl.querySelectorAll("th[data-col]").forEach((th) => {
            const col = th.dataset.col;
            th.addEventListener("click", () => {
              if (sortCol === col) {
                sortDir = sortDir === "asc" ? "desc" : "asc";
              } else {
                sortCol = col;
                sortDir = col === "name" || col === "version" ? "asc" : "desc";
              }
              rerender();
            });
          });
        }

        rerender();
      }

      resultsDiv.hidden = false;
      showOutput();
    } catch (err) {
      showError(err.message);
    } finally {
      setSubmitting(false);
    }
  });
}
