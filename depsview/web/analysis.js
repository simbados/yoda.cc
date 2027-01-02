/** Lazy-loaded dependency analysis and results renderer for depsview. */

import { createPathFinder, graphFromResults, packageId } from "./src/util/dependencyPaths.js";
import { ELSEWHERE_HEADING, PRIVATE_HEADING, SWAPPED_HEADING, groupByDomain } from "./src/output/nonStandardSources.js";
import {
  ECOSYSTEM_ORDER,
  NPM_LOCK_FILENAMES,
  PURL_TYPE,
  detectEcosystems,
  downloadsLabel,
} from "./src/ecosystems.js";
import { skippedNote, summaryText } from "./src/util/summary.js";
import { importLocal } from "./app.js";

const ALLOWED_REGISTRY_HOSTS = new Set(["www.npmjs.com", "pypi.org", "pkg.go.dev", "crates.io"]);
const NUMERIC_COLUMNS = new Set(["releaseDate", "firstReleaseDate", "releaseCount", "downloadsLastMonth"]);
const RESOLVERS = {
  npm: () => import("./src/npm/depResolver.js"),
  python: () => import("./src/python/depResolver.js"),
  go: () => import("./src/go/depResolver.js"),
  rust: () => import("./src/rust/depResolver.js"),
};

/**
 * Validates that a package URL uses HTTPS on an expected public registry host.
 * @param {string|null|undefined} rawLink
 * @param {string} [fallbackName]
 * @returns {string}
 */
export function safePackageLink(rawLink, fallbackName) {
  if (typeof rawLink === "string" && rawLink) {
    try {
      const parsed = new URL(rawLink);
      if (parsed.protocol === "https:" && ALLOWED_REGISTRY_HOSTS.has(parsed.hostname)) return parsed.href;
    } catch {
      return "#";
    }
    return "#";
  }
  return fallbackName ? `https://pypi.org/project/${encodeURIComponent(fallbackName)}/` : "#";
}

/**
 * Formats an integer with locale thousand separators, or "–" when nullish.
 * @param {number|null|undefined} n
 * @returns {string}
 */
export function formatNumber(n) {
  return n == null ? "–" : n.toLocaleString();
}

/**
 * Whole days elapsed since an ISO date string, or Infinity when missing/invalid.
 * @param {string|null|undefined} dateStr
 * @returns {number}
 */
export function daysSince(dateStr) {
  if (!dateStr || dateStr === "unknown") return Infinity;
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

function ageClass(dateStr) {
  const days = daysSince(dateStr);
  if (days <= 3) return "age-new";
  if (days <= 7) return "age-orange";
  return days <= 30 ? "age-fresh" : "";
}

function compareReleaseDateDesc(a, b) {
  const aUnk = !a || a === "unknown";
  const bUnk = !b || b === "unknown";
  if (aUnk && bUnk) return 0;
  if (aUnk) return 1;
  return bUnk ? -1 : b.localeCompare(a);
}

/**
 * Sorts a Map of resolved dependency results by a column.
 * @param {Map<string, object>} resultsMap
 * @param {string} column
 * @param {'asc'|'desc'} direction
 * @returns {Array<object>}
 */
export function sortResultsBy(resultsMap, column, direction) {
  const sign = direction === "asc" ? 1 : -1;
  const isText = column === "name" || column === "version";
  const valueOf = (row) =>
    isText ? String(row[column] ?? "") : row[column] === "unknown" ? null : (row[column] ?? null);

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
 * Returns the ecosystem a dependency file belongs to, judged by filename alone.
 * @param {string} filename
 * @returns {'npm'|'python'|'go'|'rust'|null}
 */
export function ecosystemForFilename(filename) {
  const [ecosystem = null] = detectEcosystems((name) => name === filename);
  return ecosystem;
}

/**
 * Describes in one line how a package entered the project.
 * @param {string} id
 * @param {{ kind: 'direct'|'dev'|'top', starts: string[], dependents: string[] }} found
 * @returns {string}
 */
export function describePaths(id, found) {
  const count = (n, one, many) => `${formatNumber(n)} ${n === 1 ? one : many}`;
  const total = found.dependents.length;
  const named = found.dependents.slice(0, 8).join(", ");
  const rest = total - 8;
  const needed = total
    ? `Needed by ${count(total, "package", "packages")}: ${named}${rest > 0 ? ` and ${formatNumber(rest)} more` : ""}.`
    : "";
  if (found.kind === "top") {
    if (found.starts.includes(id)) return "No other listed package needs it, so it is probably a direct dependency.";
    if (!found.starts.length) return `${needed} These packages only need each other, so there is no path to show.`;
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
 * @param {string[]} path
 * @param {number} [ends=15]
 * @returns {string[]}
 */
export function shortenPath(path, ends = 15) {
  const left = path.length - 2 * ends;
  return left <= 0 ? path : [...path.slice(0, ends), `… ${formatNumber(left)} more …`, ...path.slice(-ends)];
}

/**
 * Creates a DOM element using properties and text/node children (Trusted-Types safe).
 * @param {string} tag
 * @param {object} [props]
 * @param {...(Node|string)} children
 * @returns {HTMLElement}
 */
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

function createPathDetails(id, found) {
  const box = el("div", { className: "paths" }, el("p", {
    textContent: found ? describePaths(id, found) : "No path from a direct dependency was found.",
  }));
  if (!found) return box;

  const starts = found.starts.filter((s) => s !== id);
  if (!starts.length) return box;

  const list = el("ol");
  const more = el("button", { type: "button", className: "paths-more" });
  const show = (count) => {
    const shown = list.children.length;
    for (const start of starts.slice(shown, shown + count)) {
      const item = el("li");
      shortenPath(found.pathFrom(start)).forEach((step, i, p) => {
        if (i > 0) item.append(" → ");
        item.append(el(i === p.length - 1 ? "strong" : "span", { textContent: step }));
      });
      list.append(item);
    }
    const left = starts.length - list.children.length;
    more.hidden = left === 0;
    more.textContent = `Show ${formatNumber(Math.min(left, 50))} more`;
    return list.children[shown];
  };
  more.addEventListener("click", () => {
    const firstNew = show(50);
    if (more.hidden) {
      firstNew.tabIndex = -1;
      firstNew.focus();
    }
  });
  show(5);
  box.append(list, more);
  return box;
}

function enablePathRows(tbody, packagesByRow, pathFinder) {
  tbody.addEventListener("click", (event) => {
    const row = event.target.closest("tr");
    const pkg = packagesByRow.get(row);
    if (!pkg || event.target.closest("a")) return;
    const toggle = row.querySelector(".path-toggle");
    if (event.target !== toggle && String(window.getSelection())) return;

    const isOpen = toggle.getAttribute("aria-expanded") === "true";
    toggle.setAttribute("aria-expanded", String(!isOpen));
    if (isOpen) return row.nextElementSibling.remove();

    const id = packageId(pkg.name, pkg.version);
    const detailRow = el("tr", { className: "row-paths" });
    const cell = detailRow.insertCell();
    cell.colSpan = [...row.cells].reduce((sum, c) => sum + c.colSpan, 0);
    cell.append(createPathDetails(id, pathFinder.find(id)));
    row.after(detailRow);
  });
}

function renderSection(container, cfg) {
  const total = cfg.sorted.length;
  const summary = el(cfg.showHeader ? "span" : "p", {
    className: "summary",
    textContent: summaryText(total, cfg.directCount || null),
  });
  const sectionEl = cfg.showHeader
    ? el("details", { className: "result-section eco-section", open: true },
        el("summary", { className: "eco-summary" },
          el("span", { className: "section-title", textContent: cfg.ecosystem }), summary))
    : el("section", { className: "result-section" }, summary);
  sectionEl.dataset.ecosystem = cfg.ecosystem;

  if (cfg.source) sectionEl.append(el("p", { className: "source-files", textContent: `Files: ${cfg.source}` }));
  for (const text of [cfg.note, skippedNote(cfg.privateCount)].filter(Boolean)) {
    sectionEl.append(el("p", { className: "note note-warning", textContent: text }));
  }
  if (cfg.showDepsDev && cfg.depsDevSignals) {
    for (const line of cfg.depsDevSignals.depsDevBannerLines(cfg.sorted)) {
      const p = el("p", { className: "note note-danger", textContent: line });
      p.setAttribute("role", "alert");
      sectionEl.append(p);
    }
  }
  if (total === 0) {
    sectionEl.append(el("p", {
      textContent: cfg.hasNonStandard
        ? "None of the packages can be looked up. They are listed under non-standard sources."
        : "No dependencies found.",
    }));
    container.append(sectionEl);
    return sectionEl;
  }

  sectionEl.append(el("p", {
    className: "source-files",
    textContent: cfg.pathFinder
      ? "Click a package to see why it is here."
      : "The links between packages could not be read from this file.",
  }));

  const showFirst = cfg.ecosystem !== "go";
  const downloads = downloadsLabel(cfg.ecosystem);
  const cols = [
    ["Package", "name"],
    ["Version", "version"],
    ["Released", "releaseDate"],
    ...(showFirst ? [["First Release", "firstReleaseDate"]] : []),
    ["Releases", "releaseCount"],
    ...(downloads ? [[downloads, "downloadsLastMonth"]] : []),
    ...(cfg.showDepsDev ? [["deps.dev", "depsDevSeverity"]] : []),
  ];

  const table = el("table");
  const headerRow = table.createTHead().insertRow();
  for (const [label, col] of cols) {
    const th = el("th", { textContent: label });
    th.dataset.col = col;
    if (NUMERIC_COLUMNS.has(col)) th.classList.add("num");
    if (col === cfg.sortCol) th.classList.add(cfg.sortDir === "asc" ? "th-sort-asc" : "th-sort-desc");
    headerRow.append(th);
  }

  const tbody = table.createTBody();
  const packagesByRow = new Map();
  for (const pkg of cfg.sorted) {
    const tr = tbody.insertRow();
    const nameTd = tr.insertCell();
    if (cfg.pathFinder) {
      const id = packageId(pkg.name, pkg.version);
      const btn = el("button", { type: "button", className: "path-toggle" });
      btn.setAttribute("aria-expanded", "false");
      btn.setAttribute("aria-label", `Why is ${id} here?`);
      nameTd.append(btn);
      packagesByRow.set(tr, pkg);
      tr.classList.add("has-paths");
    }
    nameTd.append(extLink(safePackageLink(pkg.link, pkg.name), pkg.name));

    if (pkg.error) {
      tr.classList.add("row-error");
      addCell(tr, pkg.version ?? "error", { colSpan: cols.length - 1, title: pkg.error });
      continue;
    }

    addCell(tr, pkg.version, { className: "version" });
    for (const date of showFirst ? [pkg.releaseDate, pkg.firstReleaseDate] : [pkg.releaseDate]) {
      addCell(tr, formatDaysAgo(date, "unknown"), { className: ageClass(date), title: date || "" });
    }
    addCell(tr, formatNumber(pkg.releaseCount ?? 0));
    if (downloads) addCell(tr, formatNumber(pkg.downloadsLastMonth));
    if (cfg.showDepsDev && cfg.depsDevSignals) {
      const dd = pkg.depsDev ?? null;
      const text = cfg.depsDevSignals.depsDevCellText(dd, "–");
      const url = dd ? cfg.depsDevSignals.depsDevPackageUrl(cfg.ecosystem, pkg.name, pkg.version) : null;
      const td = el("td", { title: cfg.depsDevSignals.depsDevTooltip(dd) || "" });
      if (url) td.append(extLink(url, text, cfg.depsDevSignals.DEPSDEV_CLASS[dd.color] ?? ""));
      else td.textContent = text;
      tr.append(td);
    }
    cols.forEach(([, col], i) => {
      if (NUMERIC_COLUMNS.has(col)) tr.cells[i].classList.add("num");
    });
  }

  if (cfg.pathFinder) enablePathRows(tbody, packagesByRow, cfg.pathFinder);
  sectionEl.append(el("div", { className: "table-scroll" }, table));
  container.append(sectionEl);
  return sectionEl;
}

function appendNonStandardSources(sectionEl, dangerousDeps, privatePkgs) {
  const total = dangerousDeps.length + privatePkgs.length;
  if (!total) return;
  const rows = [];
  const swapped = dangerousDeps.filter((dep) => dep.isSwapped);
  for (const [deps, heading, className] of [
    [swapped, SWAPPED_HEADING, "nonstd-swapped"],
    [dangerousDeps.filter((dep) => !dep.isSwapped), ELSEWHERE_HEADING, "nonstd-warn"],
  ]) {
    if (deps.length === 0) continue;
    rows.push(el("p", { className, textContent: `⚠ ${heading}` }));
    for (const { name, spec, reason } of deps) {
      rows.push(el("p", { className: `${className} nonstd-indent`, textContent: `${name} — ${spec}  (${reason})` }));
    }
  }
  if (privatePkgs.length) {
    rows.push(el("p", { className: "nonstd-info", textContent: `ℹ ${PRIVATE_HEADING}` }));
    for (const [domain, names] of groupByDomain(privatePkgs)) {
      rows.push(el("p", { className: "nonstd-info nonstd-indent", textContent: `${domain}: ${names.join(", ")}` }));
    }
  }
  sectionEl.append(
    el("details", { className: "nonstd", open: swapped.length > 0 },
      el("summary", { textContent: `${total} non-standard source${total !== 1 ? "s" : ""}` }),
      el("div", { className: "nonstd-body" }, ...rows)),
  );
}

function showWarningDialog(warning) {
  return new Promise((resolve) => {
    let answered = false;
    const finish = (value) => {
      if (answered) return;
      answered = true;
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    const cancelBtn = el("button", { type: "button", textContent: "Cancel", className: "btn-secondary" });
    const okBtn = el("button", { type: "button", textContent: "Continue anyway", className: "btn-warning" });
    const dialog = el("dialog", { className: "warning-dialog" },
      el("h2", { textContent: "⚠ Warning" }),
      el("p", { textContent: warning }),
      el("div", { className: "warning-dialog-actions" }, cancelBtn, okBtn),
    );
    cancelBtn.addEventListener("click", () => finish(false));
    okBtn.addEventListener("click", () => finish(true));
    dialog.addEventListener("cancel", () => finish(false));
    document.body.append(dialog);
    dialog.showModal();
  });
}

async function readDependencies(ecosystem, githubRef, { includeTests, packageInputs, skippedPkgs, pastedSection }) {
  if (pastedSection) return pastedSection;
  if (packageInputs) {
    const deps = packageInputs.map(({ name, version, extras }) =>
      ecosystem === "go" ? { name, version } : { name, versionSpec: version, ...(extras && { extras }) },
    );
    return { deps, source: "package search", privatePkgs: skippedPkgs, privateCount: skippedPkgs.length };
  }
  const gh = await importLocal(() => import("./src/github/parser.js"));
  const read = {
    npm: gh.parseGithubNpmDependencies,
    python: gh.parseGithubDependencies,
    go: gh.parseGithubGoDependencies,
    rust: gh.parseGithubRustDependencies,
  }[ecosystem];
  return read(githubRef, { includeTests });
}

async function resolveEcosystem(ecosystem, githubRef, opts) {
  const { onProgress } = opts;
  const parsed = await readDependencies(ecosystem, githubRef, opts);
  const { deps, source, warning, privateCount = 0, privatePkgs = [], dangerousDeps = [] } = parsed;
  let { note = null, graph = null } = parsed;
  if (warning && !(await showWarningDialog(warning))) {
    throw new Error("Not checked: looking up these packages was cancelled.");
  }
  if (privateCount > 0) onProgress(`[${ecosystem}] ${skippedNote(privateCount)}\n`);

  const isLockFile = NPM_LOCK_FILENAMES.has(source) || source === "go.sum" || source === "Cargo.lock";
  const isInstalledList = isLockFile || (ecosystem === "python" && deps.some((d) => d.version));
  onProgress(`[${ecosystem}] Found ${deps.length} ${isInstalledList ? "installed" : "direct"} dep${deps.length === 1 ? "" : "s"} in ${source}. Resolving…\n`);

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
    const requirements = new Map(modules.map((r) => [packageId(r.name, r.version), r.requirements]));
    const selected = new Map(deps.filter((d) => d.selected).map((d) => [d.name, d.version]));
    graph = linkGoModules(modules, requirements, { knowsDirect, selected });
    const unread = modules.filter((r) => !r.requirements).length;
    if (unread > 0) {
      note = [note, `The go.mod of ${unread} ${unread === 1 ? "module" : "modules"} could not be loaded, so some paths may be missing.`]
        .filter(Boolean)
        .join(" ");
    }
    if (privateCount > 0) note = [note, "Paths through skipped modules are not shown."].filter(Boolean).join(" ");
  } else if (!isLockFile) {
    graph = graphFromResults(results);
    const rows = [...results.values()];
    if (rows.some((r) => !r.dependencies && !r.error)) graph = null;
    else if (rows.some((r) => r.direct === undefined)) graph = { ...graph, direct: null };
  }
  const directCount = [...results.values()].filter((r) => graph?.direct?.has(packageId(r.name, r.version))).length;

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
 * @param {object} ctx
 * @returns {Promise<boolean>} whether any ecosystem could be read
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
    const { parsePastedDependencies } = await importLocal(() => import("./src/pastedDepsParser.js"));
    pastedSection = await parsePastedDependencies(pasteText, ecosystemFilter, { includeTests });
    appendProgress(`Pasted content detected as ${pastedSection.source}. Resolving…\n`);
  } else {
    const isAll = ecosystemFilter === "all";
    const rawText = isAll ? urlText : pkgText;
    if (!rawText) throw new Error(isAll ? "Enter a GitHub repository URL." : "Enter at least one package name or a GitHub URL.");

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
        appendProgress(`Detected: ${ECOSYSTEM_ORDER.filter((e) => ecosystems.has(e)).join(", ")}. Resolving…\n`);
      } else {
        appendProgress(`Using: ${ecosystemFilter}. Resolving…\n`);
      }
    } else {
      const { parseMultiPackageInput, parseGoPackageSearch } = await importLocal(() => import("./src/multiPackageParser.js"));
      if (ecosystemFilter === "go") ({ packages: packageInputs, privatePkgs: skippedPkgs } = parseGoPackageSearch(rawText));
      else packageInputs = parseMultiPackageInput(rawText, ecosystemFilter);
      if (!packageInputs.length && !skippedPkgs.length) throw new Error("Enter at least one package name.");
      appendProgress(
        `Resolving ${packageInputs.length} ${ecosystemFilter} package${packageInputs.length === 1 ? "" : "s"}: ${packageInputs.map((p) => p.name).join(", ")}…\n`,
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
  if (depsDevActive && sections.some(({ results }) => [...(results?.values() ?? [])].some((p) => !p.error))) {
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
            pkg.depsDev = signals.classifyFindings(findings.get(scoreKey(PURL_TYPE[ecosystem], pkg.name, pkg.version)), pkg.version);
            pkg.depsDevSeverity = pkg.depsDev?.severity ?? null;
          }
        }
      }
      const unchecked = countUnchecked(allPkgs, findings);
      if (unchecked > 0) {
        showError(`deps.dev lookup failed for ${unchecked} of ${allPkgs.length} packages. They were not checked for known problems.`);
      }
    }
  }

  const showHeader = ordered.length >= 2;
  for (const section of sections) {
    if (!section.results) {
      const errSection = el("section", { className: "result-section" });
      if (showHeader) errSection.append(el("h2", { className: "section-title", textContent: section.ecosystem }));
      errSection.append(el("p", { className: "note note-warning", textContent: `[${section.ecosystem}] ${section.error}` }));
      resultsDiv.append(errSection);
      continue;
    }

    let sortCol = showDepsDev ? "depsDevSeverity" : "releaseDate";
    let sortDir = "desc";
    let renderedEl = null;

    const rerender = () => {
      const priorNext = renderedEl?.nextSibling ?? null;
      renderedEl?.remove();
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
      if (priorNext) resultsDiv.insertBefore(sectionEl, priorNext);
      renderedEl = sectionEl;
      appendNonStandardSources(sectionEl, section.dangerousDeps, section.privatePkgs);

      sectionEl.querySelectorAll("th[data-col]").forEach((th) => {
        th.addEventListener("click", () => {
          const col = th.dataset.col;
          sortDir = sortCol === col ? (sortDir === "asc" ? "desc" : "asc") : col === "name" || col === "version" ? "asc" : "desc";
          sortCol = col;
          rerender();
        });
      });
    };
    rerender();
  }

  resultsDiv.hidden = false;
  showOutput();
  return sections.some((section) => section.results);
}
