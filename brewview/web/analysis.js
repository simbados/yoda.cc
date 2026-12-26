/**
 * Lazy-loaded Homebrew analysis and table renderer for brewview.
 * Loaded on first form submission so initial page load stays minimal.
 */

import { importLocal } from "./app.js";

/** Columns whose cells and header are right-aligned so digits line up. */
const NUMERIC_COLUMNS = new Set(["updatedAt", "installs365"]);

/**
 * Validates that a Homebrew formula or cask URL uses HTTPS on `formulae.brew.sh`.
 * Returns "#" for any other scheme or host.
 * @param {string|null|undefined} rawLink - candidate formula/cask URL
 * @returns {string}
 */
export function safeFormulaLink(rawLink) {
  if (typeof rawLink !== "string" || !rawLink) return "#";
  try {
    const parsed = new URL(rawLink);
    if (parsed.protocol === "https:" && parsed.hostname === "formulae.brew.sh") {
      return parsed.href;
    }
  } catch {
    return "#";
  }
  return "#";
}

/**
 * Parses a freeform multi-formula input string into an array of lowercase formula names.
 * Supports comma-separated, backslash-newline and `brew outdated` formats.
 * @param {string} text - raw user input
 * @returns {string[]} ordered, deduplicated list of formula names
 */
export function parseBrewInput(text) {
  const MAX_NAMES = 50;
  return text
    .replace(/\\[ \t]*\n[ \t]*/g, ",")
    .split(/[,\n]+/)
    .map((part) => (part.trim().split(/\s+/)[0] ?? "").toLowerCase())
    .filter(Boolean)
    .filter((v, i, a) => a.indexOf(v) === i)
    .slice(0, MAX_NAMES);
}

/**
 * Returns the number of whole days elapsed between today and an ISO date string.
 * @param {string|null|undefined} dateStr
 * @returns {number}
 */
export function daysSince(dateStr) {
  if (!dateStr) return Infinity;
  const ms = Date.now() - new Date(dateStr).getTime();
  if (isNaN(ms)) return Infinity;
  return Math.floor(ms / 86_400_000);
}

/**
 * Formats an ISO date string as a relative age in days.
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
 * Formats an integer with locale-aware thousand separators.
 * @param {number|null|undefined} n
 * @returns {string}
 */
export function formatInstalls(n) {
  if (n == null) return "–";
  return n.toLocaleString();
}

/**
 * Sorts a Map of resolved packages by a given column.
 * @param {Map<string, object>} resultsMap
 * @param {'name'|'type'|'version'|'updatedAt'|'installs365'} column
 * @param {'asc'|'desc'} direction
 * @returns {Array<object>}
 */
export function sortResultsBy(resultsMap, column, direction) {
  const sign = direction === "asc" ? 1 : -1;
  const isText = column !== "installs365" && column !== "updatedAt";

  return [...resultsMap.values()].sort((a, b) => {
    const aVal = a[column] ?? (isText ? "" : null);
    const bVal = b[column] ?? (isText ? "" : null);
    if ((aVal === null) !== (bVal === null)) return aVal === null ? 1 : -1;
    if (aVal !== null) {
      const cmp = typeof aVal === "string" ? aVal.localeCompare(bVal) : aVal - bVal;
      if (cmp !== 0) return sign * cmp;
    }
    return isText ? 0 : a.name.localeCompare(b.name);
  });
}

/**
 * Appends a `<td>` with text content to a row and returns the cell.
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
 * Populates the results container with a summary line and a dependency table.
 * @param {HTMLElement} container
 * @param {Array<object>} sorted - result objects from sortResultsBy()
 */
function renderResults(container, sorted) {
  container.hidden = false;
  container.replaceChildren();

  const total = sorted.length;
  const rootCount = sorted.filter((p) => p.depth === 0).length;
  const directCount = sorted.filter((p) => p.depth === 1).length;
  const transitiveCount = sorted.filter((p) => p.depth > 1).length;

  const summary = document.createElement("p");
  summary.className = "summary";
  if (rootCount > 0 && (directCount > 0 || transitiveCount > 0)) {
    const rootLabel = `${rootCount} root${rootCount !== 1 ? "s" : ""}`;
    summary.textContent =
      `${total} package${total !== 1 ? "s" : ""} total ` +
      `(${rootLabel}, ${directCount} direct, ${transitiveCount} transitive)`;
  } else {
    summary.textContent = `${total} package${total !== 1 ? "s" : ""} total`;
  }
  container.appendChild(summary);

  if (total === 0) {
    const msg = document.createElement("p");
    msg.textContent = "No packages found.";
    container.appendChild(msg);
    return;
  }

  const table = document.createElement("table");
  const thead = table.createTHead();
  const headerRow = thead.insertRow();
  const COL_DEFS = [
    ["Package", "name"],
    ["Type", "type"],
    ["Version", "version"],
    ["Updated", "updatedAt"],
    ["Installs/year", "installs365"],
  ];
  for (const [label, col] of COL_DEFS) {
    const th = document.createElement("th");
    th.textContent = label;
    th.dataset.col = col;
    if (NUMERIC_COLUMNS.has(col)) th.classList.add("num");
    headerRow.appendChild(th);
  }

  const tbody = table.createTBody();
  for (const pkg of sorted) {
    const tr = tbody.insertRow();

    const nameTd = tr.insertCell();
    const a = document.createElement("a");
    a.href = safeFormulaLink(pkg.link);
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = pkg.name;
    nameTd.appendChild(a);
    if (pkg.caskAlsoExists) {
      const hint = document.createElement("a");
      hint.href = `https://formulae.brew.sh/cask/${encodeURIComponent(pkg.name)}`;
      hint.target = "_blank";
      hint.rel = "noopener noreferrer";
      hint.textContent = "cask";
      hint.className = "cask-hint";
      nameTd.appendChild(hint);
    }

    addCell(tr, pkg.type);

    if (pkg.error) {
      tr.className = "row-error";
      const td = addCell(tr, pkg.error);
      td.colSpan = 3;
      continue;
    }

    addCell(tr, pkg.version).className = "version";
    const updatedCell = addCell(tr, formatDaysAgo(pkg.updatedAt, "–"));
    if (pkg.updatedAt) updatedCell.title = pkg.updatedAt;
    if (daysSince(pkg.updatedAt) <= 7) updatedCell.className = "age-new";
    else if (daysSince(pkg.updatedAt) <= 30) updatedCell.className = "age-fresh";
    addCell(tr, formatInstalls(pkg.installs365));

    COL_DEFS.forEach(([, col], i) => {
      if (NUMERIC_COLUMNS.has(col)) tr.cells[i].classList.add("num");
    });
  }

  const tableScroll = document.createElement("div");
  tableScroll.className = "table-scroll";
  tableScroll.appendChild(table);
  container.appendChild(tableScroll);
}

/**
 * Executes a Homebrew dependency resolution and renders the sortable table.
 * @param {object} ctx - form values and UI callbacks from `app.js`
 * @returns {Promise<void>}
 */
export async function runAnalysis(ctx) {
  const {
    rawInput,
    token,
    includeBuildDeps,
    progressDiv,
    resultsDiv,
    appendProgress,
    showError,
    showOutput,
  } = ctx;

  const names = parseBrewInput(rawInput);
  if (names.length === 0) {
    showError("Enter at least one formula or cask name.");
    return;
  }

  const [{ resolve }, { setGithubToken }] = await Promise.all([
    importLocal(() => import("./src/homebrew/resolver.js")),
    importLocal(() => import("./src/homebrew/client.js")),
  ]);
  setGithubToken(token || null);
  const { results, rateLimited } = await resolve(names, {
    includeBuildDeps,
    onProgress: (msg) => appendProgress(msg + "\n"),
  });

  progressDiv.hidden = true;

  if (rateLimited) {
    showError(
      'GitHub API rate limit reached — some "Updated" dates could not be fetched. ' +
        "Add a GitHub token to raise the limit to 5 000 req/hr, or wait for the unauthenticated limit (60/hr) to reset.",
    );
  }

  let sortCol = "updatedAt";
  let sortDir = "desc";

  function rerender() {
    renderResults(resultsDiv, sortResultsBy(results, sortCol, sortDir));

    resultsDiv.querySelectorAll("th[data-col]").forEach((th) => {
      const col = th.dataset.col;
      th.classList.toggle("th-sort-asc", col === sortCol && sortDir === "asc");
      th.classList.toggle("th-sort-desc", col === sortCol && sortDir === "desc");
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
  showOutput();
}
