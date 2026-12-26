/**
 * Lazy-loaded dependency analysis and results-rendering engine for depsview.
 * Loaded on first form submission so initial page load stays minimal.
 *
 * Pure utility functions are exported for testing with the Node.js test runner
 * without a DOM.
 */

import { createPathFinder, graphFromResults, packageId } from "./src/util/dependencyPaths.js";
import { groupByDomain } from "./src/output/nonStandardSources.js";
import {
  ECOSYSTEM_ORDER,
  NPM_LOCK_FILENAMES,
  PURL_TYPE,
  detectEcosystems,
  downloadsLabel,
} from "./src/ecosystems.js";
import { skippedNote, summaryText } from "./src/util/summary.js";
import { importLocal } from "./app.js";

/** Registry hostnames allowed in rendered package links. */
const ALLOWED_REGISTRY_HOSTS = new Set(["www.npmjs.com", "pypi.org", "pkg.go.dev", "crates.io"]);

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

/** Loads the module that looks up the packages of an ecosystem. */
const RESOLVERS = {
  npm: () => import("./src/npm/depResolver.js"),
  python: () => import("./src/python/depResolver.js"),
  go: () => import("./src/go/depResolver.js"),
  rust: () => import("./src/rust/depResolver.js"),
};

// ── Pure utility functions (exported for testing) ─────────────────────────────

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
 * Returns the CSS class for a date cell: new up to 3 days, orange up to 7, fresh up to 30.
 * @param {string|null|undefined} dateStr
 * @returns {string} empty for older or unknown dates
 */
function ageClass(dateStr) {
  const days = daysSince(dateStr);
  if (days <= 3) return "age-new";
  if (days <= 7) return "age-orange";
  return days <= 30 ? "age-fresh" : "";
}

/**
 * Compares two release-date strings so that newer dates come first and
 * missing/"unknown" dates come last. Used as a tie-breaker.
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
  const isText = column === "name" || column === "version";
  const valueOf = (row) => {
    if (isText) return String(row[column] ?? "");
    return row[column] === "unknown" ? null : (row[column] ?? null);
  };

  return [...resultsMap.values()].sort((a, b) => {
    const aVal = valueOf(a);
    const bVal = valueOf(b);
    if ((aVal === null) !== (bVal === null)) return aVal === null ? 1 : -1;
    if (aVal !== null) {
      const cmp = typeof aVal === "string" ? aVal.localeCompare(bVal) : aVal - bVal;
      if (cmp !== 0) return sign * cmp;
      if (column === "depsDevSeverity") {
        const byRelease = compareReleaseDateDesc(a.releaseDate, b.releaseDate);
        if (byRelease !== 0) return byRelease;
      }
    }
    return isText ? 0 : a.name.localeCompare(b.name);
  });
}

/**
 * Returns the ecosystem a dependency file belongs to, judged by its name alone.
 * @param {string} filename - e.g. "Cargo.lock"
 * @returns {'npm'|'python'|'go'|'rust'|null} null when the name is not a known dependency file
 */
export function ecosystemForFilename(filename) {
  const [ecosystem = null] = detectEcosystems((name) => name === filename);
  return ecosystem;
}

/**
 * Describes in one line how a package got into the project.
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
 * @param {HTMLElement} container
 * @param {object} cfg
 * @returns {HTMLElement} the section element
 */
function renderSection(container, cfg) {
  const total = cfg.sorted.length;
  const summary = document.createElement(cfg.showHeader ? "span" : "p");
  summary.className = "summary";
  summary.textContent = summaryText(total, cfg.directCount || null);

  let sectionEl;
  if (cfg.showHeader) {
    sectionEl = document.createElement("details");
    sectionEl.className = "result-section eco-section";
    sectionEl.open = true;

    const summaryEl = document.createElement("summary");
    summaryEl.className = "eco-summary";
    const titleEl = document.createElement("span");
    titleEl.className = "section-title";
    titleEl.textContent = cfg.ecosystem;
    summaryEl.append(titleEl, summary);
    sectionEl.appendChild(summaryEl);
  } else {
    sectionEl = document.createElement("section");
    sectionEl.className = "result-section";
    sectionEl.appendChild(summary);
  }
  sectionEl.dataset.ecosystem = cfg.ecosystem;

  if (cfg.source) {
    const sourceEl = document.createElement("p");
    sourceEl.className = "source-files";
    sourceEl.textContent = `Files: ${cfg.source}`;
    sectionEl.appendChild(sourceEl);
  }

  for (const noteText of [cfg.note, skippedNote(cfg.privateCount)].filter(Boolean)) {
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
  const downloads = downloadsLabel(cfg.ecosystem);
  if (downloads) COL_DEFS.push([downloads, "downloadsLastMonth"]);
  if (cfg.showDepsDev) COL_DEFS.push(["deps.dev", "depsDevSeverity"]);

  for (const [label, col] of COL_DEFS) {
    const th = document.createElement("th");
    th.textContent = label;
    th.dataset.col = col;
    if (NUMERIC_COLUMNS.has(col)) th.classList.add("num");
    if (col === cfg.sortCol) {
      th.classList.add(cfg.sortDir === "asc" ? "th-sort-asc" : "th-sort-desc");
    }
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

    for (const date of showFirst ? [pkg.releaseDate, pkg.firstReleaseDate] : [pkg.releaseDate]) {
      const dateCell = addCell(tr, formatDaysAgo(date, "unknown"));
      if (date) dateCell.title = date;
      dateCell.className = ageClass(date);
    }

    addCell(tr, formatNumber(pkg.releaseCount ?? 0));
    if (downloads) addCell(tr, formatNumber(pkg.downloadsLastMonth));
    if (cfg.showDepsDev && cfg.depsDevSignals) {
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
        ddLink.className = cfg.depsDevSignals.DEPSDEV_CLASS[dd.color] ?? "";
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
 * @param {HTMLElement} sectionEl
 * @param {Array<{ name: string, spec: string, reason: string }>} dangerousDeps
 * @param {Array<{ name: string, url: string }>} privatePkgs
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
 * Renders one section into an error banner.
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
 * Reads the dependencies of one ecosystem from the chosen input.
 * @param {'npm'|'python'|'go'|'rust'} ecosystem
 * @param {object|null} githubRef
 * @param {object} opts
 * @returns {Promise<object>}
 */
async function readDependencies(ecosystem, githubRef, opts) {
  const { includeTests, packageInputs, skippedPkgs, pastedSection } = opts;
  if (pastedSection) return pastedSection;
  if (packageInputs) {
    const deps = packageInputs.map(({ name, version, extras }) =>
      ecosystem === "go"
        ? { name, version }
        : { name, versionSpec: version, ...(extras && { extras }) },
    );
    const skipped = { privatePkgs: skippedPkgs, privateCount: skippedPkgs.length };
    return { deps, source: "package search", ...skipped };
  }
  const github = await importLocal(() => import("./src/github/parser.js"));
  const read = {
    npm: github.parseGithubNpmDependencies,
    python: github.parseGithubDependencies,
    go: github.parseGithubGoDependencies,
    rust: github.parseGithubRustDependencies,
  }[ecosystem];
  return read(githubRef, { includeTests });
}

/**
 * Reads the dependencies of one ecosystem and looks them up.
 * @param {'npm'|'python'|'go'|'rust'} ecosystem
 * @param {object|null} githubRef
 * @param {object} opts
 * @returns {Promise<object>}
 */
async function resolveEcosystem(ecosystem, githubRef, opts) {
  const { onProgress } = opts;
  const parsed = await readDependencies(ecosystem, githubRef, opts);
  const { deps, source, warning, privateCount = 0, privatePkgs = [], dangerousDeps = [] } = parsed;
  let { note = null, graph = null } = parsed;
  if (warning && !(await showWarningDialog(warning))) {
    throw new Error("Not checked: looking up these packages was cancelled.");
  }
  if (privateCount > 0) onProgress(`[${ecosystem}] ${skippedNote(privateCount)}\n`);

  const isLockFile =
    NPM_LOCK_FILENAMES.has(source) || source === "go.sum" || source === "Cargo.lock";
  const isInstalledList = isLockFile || (ecosystem === "python" && deps.some((d) => d.version));
  onProgress(
    `[${ecosystem}] Found ${deps.length} ${isInstalledList ? "installed" : "direct"} dep${deps.length === 1 ? "" : "s"} in ${source}. Resolving…\n`,
  );

  const { resolveDependencies } = await importLocal(RESOLVERS[ecosystem]);
  const results = await resolveDependencies(deps, {
    onProgress: (msg) => onProgress(`[${ecosystem}] ${msg}\n`),
    heldBack: [...dangerousDeps, ...privatePkgs].map((d) => d.name),
    followTransitive: source === "package search",
    withRequirements: true,
  });

  if (ecosystem === "go") {
    const { linkGoModules } = await importLocal(() => import("./src/go/moduleGraph.js"));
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
      const pathsNote = "Paths through skipped modules are not shown.";
      note = [note, pathsNote].filter(Boolean).join(" ");
    }
  } else if (!isLockFile) {
    graph = graphFromResults(results);
    const rows = [...results.values()];
    if (rows.some((r) => !r.dependencies && !r.error)) graph = null;
    else if (rows.some((r) => r.direct === undefined)) graph = { ...graph, direct: null };
  }
  const directCount = [...results.values()].filter((r) =>
    graph?.direct?.has(packageId(r.name, r.version)),
  ).length;

  return {
    ecosystem,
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

/**
 * Executes a full browser analysis submission and renders all resulting sections.
 * @param {object} ctx - form values and UI callbacks from `app.js`
 * @returns {Promise<void>}
 */
export async function runAnalysis(ctx) {
  const {
    inputSource,
    ecosystemFilter,
    urlText,
    pkgText,
    pasteText,
    token,
    includeTests,
    depsDevActive,
    resultsDiv,
    progressDiv,
    appendProgress,
    showError,
    showOutput,
  } = ctx;

  let ecosystems = new Set([ecosystemFilter]);
  let githubRef = null;
  let packageInputs = null;
  let skippedPkgs = [];
  let pastedSection = null;

  if (inputSource === "paste") {
    if (!pasteText) throw new Error("Paste some dependency-file content.");
    const { parsePastedDependencies } = await importLocal(() =>
      import("./src/pastedDepsParser.js"),
    );
    pastedSection = await parsePastedDependencies(pasteText, ecosystemFilter, { includeTests });
    appendProgress(`Pasted content detected as ${pastedSection.source}. Resolving…\n`);
  } else {
    const isAll = ecosystemFilter === "all";
    const rawText = isAll ? urlText : pkgText;
    if (!rawText) {
      throw new Error(
        isAll
          ? "Enter a GitHub repository URL."
          : "Enter at least one package name or a GitHub URL.",
      );
    }

    if (isAll || /^https?:\/\//i.test(rawText)) {
      const [{ parseGithubUrl }, { listDirectory, setGithubToken }] = await Promise.all([
        importLocal(() => import("./src/github/url.js")),
        importLocal(() => import("./src/github/client.js")),
      ]);
      setGithubToken(token || null);
      githubRef = parseGithubUrl(rawText);
      if (isAll) {
        appendProgress("Detecting ecosystems…\n");
        const { owner, repo, subpath, ref } = githubRef;
        const listing = (await listDirectory(owner, repo, subpath, ref)) ?? [];
        ecosystems = detectEcosystems((name) => listing.some((entry) => entry.name === name));
        if (ecosystems.size === 0) ecosystems = new Set(["python"]);
        const detected = ECOSYSTEM_ORDER.filter((eco) => ecosystems.has(eco));
        appendProgress(`Detected: ${detected.join(", ")}. Resolving…\n`);
      } else {
        appendProgress(`Using: ${ecosystemFilter}. Resolving…\n`);
      }
    } else {
      const { parseMultiPackageInput, parseGoPackageSearch } = await importLocal(() =>
        import("./src/multiPackageParser.js"),
      );
      if (ecosystemFilter === "go") {
        ({ packages: packageInputs, privatePkgs: skippedPkgs } = parseGoPackageSearch(rawText));
      } else {
        packageInputs = parseMultiPackageInput(rawText, ecosystemFilter);
      }
      if (packageInputs.length === 0 && skippedPkgs.length === 0) {
        throw new Error("Enter at least one package name.");
      }
      const names = packageInputs.map((p) => p.name).join(", ");
      appendProgress(
        `Resolving ${packageInputs.length} ${ecosystemFilter} package${packageInputs.length === 1 ? "" : "s"}: ${names}…\n`,
      );
    }
  }

  const ordered = ECOSYSTEM_ORDER.filter((eco) => ecosystems.has(eco));

  const sections = await Promise.all(
    ordered.map(async (ecosystem) => {
      try {
        return await resolveEcosystem(ecosystem, githubRef, {
          includeTests,
          onProgress: appendProgress,
          packageInputs,
          skippedPkgs,
          pastedSection,
        });
      } catch (err) {
        return { ecosystem, error: err.message };
      }
    }),
  );

  progressDiv.hidden = true;

  let showDepsDev = false;
  let depsDevSignals = null;
  const anyResolved = sections.some(({ results }) =>
    [...(results?.values() ?? [])].some((pkg) => !pkg.error),
  );
  if (depsDevActive && anyResolved) {
    const [{ countUnchecked, fetchDepsDevFindings, packagesForDepsDev }, signals, { scoreKey }] =
      await Promise.all([
        importLocal(() => import("./src/depsdev/client.js")),
        importLocal(() => import("./src/depsdev/signals.js")),
        importLocal(() => import("./src/util/scoreKey.js")),
      ]);
    const allPkgs = packagesForDepsDev(sections);
    if (allPkgs.length > 0) {
      appendProgress("Checking packages against deps.dev…\n");
      depsDevSignals = signals;
      const findings = await fetchDepsDevFindings(allPkgs);
      progressDiv.hidden = true;

      if (findings.size > 0) {
        showDepsDev = true;
        for (const { ecosystem, results } of sections) {
          for (const pkg of results?.values() ?? []) {
            if (pkg.error) continue;
            const key = scoreKey(PURL_TYPE[ecosystem], pkg.name, pkg.version);
            pkg.depsDev = signals.classifyFindings(findings.get(key), pkg.version);
            pkg.depsDevSeverity = pkg.depsDev?.severity ?? null;
          }
        }
      }
      const unchecked = countUnchecked(allPkgs, findings);
      if (unchecked > 0) {
        showError(
          `deps.dev lookup failed for ${unchecked} of ${allPkgs.length} packages. They were not checked for known problems.`,
        );
      }
    }
  }

  const showHeader = ordered.length >= 2;

  for (const section of sections) {
    if (!section.results) {
      renderSectionError(resultsDiv, section.ecosystem, section.error, showHeader);
      continue;
    }

    let sortCol = showDepsDev ? "depsDevSeverity" : "releaseDate";
    let sortDir = "desc";
    let renderedEl = null;

    function rerender() {
      const prior = renderedEl;
      const priorNextSibling = prior ? prior.nextSibling : null;
      if (prior) prior.remove();

      const sectionEl = renderSection(resultsDiv, {
        ecosystem: section.ecosystem,
        showHeader,
        sorted: sortResultsBy(section.results, sortCol, sortDir),
        directCount: section.directCount,
        source: section.source,
        note: section.note,
        privateCount: section.privateCount,
        hasNonStandard: section.dangerousDeps.length + section.privatePkgs.length > 0,
        sortCol,
        sortDir,
        showDepsDev,
        depsDevSignals,
        pathFinder: section.pathFinder,
      });
      if (priorNextSibling) resultsDiv.insertBefore(sectionEl, priorNextSibling);
      renderedEl = sectionEl;
      appendNonStandardSources(sectionEl, section.dangerousDeps, section.privatePkgs);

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
}
