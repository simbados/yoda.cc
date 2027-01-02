/** Lazy-loaded Homebrew analysis and table renderer for brewview. */

import { importLocal } from "./app.js";

const NUMERIC_COLUMNS = new Set(["updatedAt", "installs365"]);

/**
 * Validates that a Homebrew formula or cask URL uses HTTPS on `formulae.brew.sh`.
 * @param {string|null|undefined} rawLink
 * @returns {string}
 */
export function safeFormulaLink(rawLink) {
  if (typeof rawLink !== "string" || !rawLink) return "#";
  try {
    const parsed = new URL(rawLink);
    return parsed.protocol === "https:" && parsed.hostname === "formulae.brew.sh" ? parsed.href : "#";
  } catch {
    return "#";
  }
}

/**
 * Parses comma-separated, backslash-newline or `brew outdated` input into lowercase names.
 * @param {string} text
 * @returns {string[]}
 */
export function parseBrewInput(text) {
  return text
    .replace(/\\[ \t]*\n[ \t]*/g, ",")
    .split(/[,\n]+/)
    .map((part) => (part.trim().split(/\s+/)[0] ?? "").toLowerCase())
    .filter(Boolean)
    .filter((v, i, a) => a.indexOf(v) === i)
    .slice(0, 50);
}

/**
 * Whole days elapsed since an ISO date string, or Infinity when missing/invalid.
 * @param {string|null|undefined} dateStr
 * @returns {number}
 */
export function daysSince(dateStr) {
  if (!dateStr) return Infinity;
  const ms = Date.now() - new Date(dateStr).getTime();
  return isNaN(ms) ? Infinity : Math.floor(ms / 86_400_000);
}

/**
 * Formats an ISO date string as a relative age in days.
 * @param {string|null|undefined} dateStr
 * @param {string} fallback
 * @returns {string}
 */
export function formatDaysAgo(dateStr, fallback) {
  const days = daysSince(dateStr);
  if (!Number.isFinite(days)) return fallback;
  if (days <= 0) return "today";
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

/**
 * Formats an integer with locale thousand separators, or "–" when nullish.
 * @param {number|null|undefined} n
 * @returns {string}
 */
export function formatInstalls(n) {
  return n == null ? "–" : n.toLocaleString();
}

/**
 * Sorts a Map of resolved packages by a column.
 * @param {Map<string, object>} resultsMap
 * @param {string} column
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

function el(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) Object.assign(node, props);
  if (children.length) node.append(...children);
  return node;
}

function addCell(row, text, props) {
  const td = row.insertCell();
  td.textContent = text;
  if (props) Object.assign(td, props);
  return td;
}

function extLink(href, text, className = "") {
  return el("a", { href, target: "_blank", rel: "noopener noreferrer", textContent: text, className });
}

function renderResults(container, sorted) {
  container.hidden = false;
  container.replaceChildren();

  const total = sorted.length;
  const roots = sorted.filter((p) => p.depth === 0).length;
  const direct = sorted.filter((p) => p.depth === 1).length;
  const transitive = sorted.filter((p) => p.depth > 1).length;
  const summaryText =
    roots > 0 && (direct > 0 || transitive > 0)
      ? `${total} package${total !== 1 ? "s" : ""} total (${roots} root${roots !== 1 ? "s" : ""}, ${direct} direct, ${transitive} transitive)`
      : `${total} package${total !== 1 ? "s" : ""} total`;
  container.append(el("p", { className: "summary", textContent: summaryText }));

  if (!total) return container.append(el("p", { textContent: "No packages found." }));

  const cols = [
    ["Package", "name"],
    ["Type", "type"],
    ["Version", "version"],
    ["Updated", "updatedAt"],
    ["Installs/year", "installs365"],
  ];
  const table = el("table");
  const headerRow = table.createTHead().insertRow();
  for (const [label, col] of cols) {
    const th = el("th", { textContent: label });
    th.dataset.col = col;
    if (NUMERIC_COLUMNS.has(col)) th.classList.add("num");
    headerRow.append(th);
  }

  const tbody = table.createTBody();
  for (const pkg of sorted) {
    const tr = tbody.insertRow();
    const nameTd = tr.insertCell();
    nameTd.append(extLink(safeFormulaLink(pkg.link), pkg.name));
    if (pkg.caskAlsoExists) {
      nameTd.append(extLink(`https://formulae.brew.sh/cask/${encodeURIComponent(pkg.name)}`, "cask", "cask-hint"));
    }
    addCell(tr, pkg.type);
    if (pkg.error) {
      tr.className = "row-error";
      addCell(tr, pkg.error, { colSpan: 3 });
      continue;
    }
    addCell(tr, pkg.version, { className: "version" });
    const age = daysSince(pkg.updatedAt);
    addCell(tr, formatDaysAgo(pkg.updatedAt, "–"), {
      title: pkg.updatedAt || "",
      className: age <= 7 ? "age-new" : age <= 30 ? "age-fresh" : "",
    });
    addCell(tr, formatInstalls(pkg.installs365));
    cols.forEach(([, col], i) => {
      if (NUMERIC_COLUMNS.has(col)) tr.cells[i].classList.add("num");
    });
  }
  container.append(el("div", { className: "table-scroll" }, table));
}

/**
 * Executes a Homebrew dependency resolution and renders the sortable table.
 * @param {object} ctx
 * @returns {Promise<boolean>} whether a table is shown
 */
export async function runAnalysis({ rawInput, token, includeBuildDeps, progressDiv, resultsDiv, appendProgress, showError, showOutput }) {
  const names = parseBrewInput(rawInput);
  if (!names.length) {
    showError("Enter at least one formula or cask name.");
    return false;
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
  const rerender = () => {
    renderResults(resultsDiv, sortResultsBy(results, sortCol, sortDir));
    resultsDiv.querySelectorAll("th[data-col]").forEach((th) => {
      const col = th.dataset.col;
      th.classList.toggle("th-sort-asc", col === sortCol && sortDir === "asc");
      th.classList.toggle("th-sort-desc", col === sortCol && sortDir === "desc");
      th.addEventListener("click", () => {
        sortDir = sortCol === col ? (sortDir === "asc" ? "desc" : "asc") : col === "name" || col === "version" ? "asc" : "desc";
        sortCol = col;
        rerender();
      });
    });
  };
  rerender();
  showOutput();
  return true;
}
