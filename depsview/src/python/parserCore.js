/**
 * Pure Python dependency-string parsers — no Node.js imports.
 * This module is intentionally free of `node:fs`, `node:path`, and any other
 * Node-only API so it can be imported unchanged in a browser context as well
 * as in Node.js. File-system operations (reading files, resolving -r includes)
 * live in parser.js which wraps this module for CLI use.
 */

/**
 * Normalizes a Poetry-style version constraint to a PEP 440-compatible specifier.
 * Maps `^X.Y` to `>=X.Y` (close enough for resolution purposes) and `~X.Y` to `~=X.Y`.
 * @param {string} spec - raw Poetry version constraint
 * @returns {string|null} PEP 440 specifier string, or null if it means "any version"
 */
function normalizePoetrySpec(spec) {
  const s = spec.trim();
  if (!s || s === "*") return null;
  if (s.startsWith("^")) return `>=${s.slice(1)}`;
  if (s.startsWith("~") && !s.startsWith("~=")) return `~=${s.slice(1)}`;
  return s;
}

/**
 * Extracts the string values from TOML array text (may be multiline).
 * A basic string ("...") ends only at an unescaped double quote and a literal
 * string ('...') only at the next single quote, so quotes of the other kind
 * inside a string are kept as content. `#` comments outside strings are skipped.
 *
 * Examples:
 *   `[ "a", 'b' ]`                                → ["a", "b"]
 *   `[ "cffi>=2; impl != 'PyPy'" ]`               → ["cffi>=2; impl != 'PyPy'"]
 *   `[ # don't "x"\n "click" ]`                   → ["click"]
 *   `[ "say \"hi\"" ]`                            → ['say "hi"']
 * @param {string} text - TOML array text
 * @returns {string[]} the decoded string values, in order
 */
function extractTomlStrings(text) {
  const strings = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "#") {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? text.length : nl + 1;
    } else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end === -1) break;
      strings.push(text.slice(i + 1, end));
      i = end + 1;
    } else if (ch === '"') {
      let value = "";
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        if (text[j] === "\\" && j + 1 < text.length) {
          value += text[j + 1];
          j += 2;
        } else {
          value += text[j];
          j += 1;
        }
      }
      if (j >= text.length) break;
      strings.push(value);
      i = j + 1;
    } else {
      i += 1;
    }
  }
  return strings;
}

/**
 * Returns the TOML array bracket depth after scanning one line, starting from
 * `depth`. Brackets inside "..." / '...' strings and after a `#` comment are
 * ignored, so PEP 508 extras like `requests[socks]` do not affect the depth.
 * Single-line strings cannot span lines in TOML, so depth is the only state
 * that needs to carry over between lines. Scanning stops once depth returns
 * to 0 (the array is closed).
 *
 * Examples:
 *   tomlArrayDepthAfterLine('["a", "b"]', 0)          → 0  (opened and closed)
 *   tomlArrayDepthAfterLine('[', 0)                   → 1
 *   tomlArrayDepthAfterLine('  "requests[socks]>=2",', 1) → 1
 *   tomlArrayDepthAfterLine('  # see [docs]', 1)      → 1
 *   tomlArrayDepthAfterLine(']', 1)                   → 0
 * @param {string} line - one line of TOML text
 * @param {number} depth - bracket depth before this line
 * @returns {number} bracket depth after this line
 */
function tomlArrayDepthAfterLine(line, depth) {
  let d = depth;
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\") i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      break;
    } else if (ch === "[") {
      d += 1;
    } else if (ch === "]") {
      d -= 1;
      if (d <= 0) return 0;
    }
  }
  return d;
}

/**
 * Extracts dependency strings from a TOML array literal (may be multiline).
 * Reads all quoted strings from the text and parses each as a dependency.
 * Returns a new array rather than mutating a caller-supplied accumulator.
 * @param {string} text - TOML array text, e.g. `[ "requests>=2.0", "click" ]`
 * @returns {Array<{ name: string, versionSpec: string|null }>}
 */
function extractTomlArrayDeps(text) {
  return extractTomlStrings(text)
    .map((s) => parseDependencyString(s))
    .filter(Boolean);
}

/**
 * Parses a single PEP 508 dependency string into a name + version spec pair.
 * Strips extras (`[security]`), environment markers (`;python_version>=...`), and
 * surrounding parentheses around the version spec.
 * @param {string} depStr - raw dependency string, e.g. "requests>=2.0", "click (>=7.0)"
 * @returns {{ name: string, versionSpec: string|null }|null} parsed dep, or null if unparseable / should skip
 */
function parseDependencyString(depStr) {
  if (!depStr || typeof depStr !== "string") return null;

  // Strip PEP 508 environment markers: "pkg>=1; python_version < '3.11'" → "pkg>=1"
  const trimmed = depStr.split(";")[0].trim();
  if (!trimmed) return null;

  // Skip URLs and local paths
  if (/^(https?:|git\+|file:|\.\/|\.\.\/|\/)/i.test(trimmed)) return null;

  // Strip extras like [security] or [socks]
  const noExtras = trimmed.replace(/\[[^\]]*\]/g, "");

  // Match package name (PEP 508: starts with letter/digit, may contain ._-)
  const nameMatch = noExtras.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)\s*/);
  if (!nameMatch) return null;

  const name = nameMatch[1];
  let rest = noExtras.slice(nameMatch[0].length).trim();

  // Skip PEP 508 URL requirements: "requests @ https://..."
  if (rest.startsWith("@")) return null;

  // Strip wrapping parentheses: "requests (>=2.0)" → ">=2.0"
  if (rest.startsWith("(") && rest.endsWith(")")) {
    rest = rest.slice(1, -1).trim();
  }

  return { name, versionSpec: rest || null };
}

/**
 * Parses requirements.txt content with no `-r`/`--requirement` include resolution.
 * Unlike parser.js's parseRequirementsTxt (filesystem includes) and
 * github/parser.js's parseRequirementsTxtAsync (GitHub-fetched includes), this
 * pure variant has no repository or filesystem context to resolve includes
 * against — include lines are collected into `skippedIncludes` instead of
 * being followed, so callers (e.g. pasted-text parsing) can surface a note
 * rather than silently dropping or failing to resolve them.
 * @param {string} content - raw requirements.txt content
 * @param {boolean} [includeTests=false] - currently has no effect (there are no
 *   include files to classify as test-only here); kept for signature symmetry
 *   with the other parserCore functions.
 * @returns {{
 *   deps: Array<{ name: string, versionSpec: string|null }>,
 *   dangerousDeps: Array<{ name: string, spec: string, reason: string }>,
 *   skippedIncludes: string[]
 * }}
 */
function parseRequirementsTxtLines(content, includeTests = false) {
  void includeTests;
  const deps = [];
  const dangerousDeps = [];
  const skippedIncludes = [];

  for (let line of content.split("\n")) {
    line = line.split("#")[0].trim();
    while (line.endsWith("\\")) line = line.slice(0, -1).trim();
    if (!line) continue;

    if (/^(-r|--requirement)\s+/.test(line)) {
      skippedIncludes.push(line.replace(/^(-r|--requirement)\s+/, "").trim());
      continue;
    }

    if (/^-/.test(line)) continue;

    const dep = parseDependencyString(line);
    if (dep) {
      deps.push(dep);
    } else {
      const danger = parsePep508UrlRequirement(line);
      if (danger) dangerousDeps.push(danger);
    }
  }

  return { deps, dangerousDeps, skippedIncludes };
}

/**
 * Parses a PEP 508 requires_dist entry from PyPI into a { name, versionSpec } pair.
 * Returns null for extras-conditional dependencies (e.g. `pytest; extra == "test"`)
 * and for environment markers that restrict to optional contexts.
 * @param {string} dep - raw requires_dist string from PyPI JSON API
 * @returns {{ name: string, versionSpec: string|null }|null}
 */
function parseRequiresDist(dep) {
  if (!dep || typeof dep !== "string") return null;

  const semicolonIdx = dep.indexOf(";");
  const depPart = semicolonIdx !== -1 ? dep.slice(0, semicolonIdx) : dep;
  const markerPart = semicolonIdx !== -1 ? dep.slice(semicolonIdx + 1) : "";

  // Skip dependencies that only apply when an optional extra is installed
  if (markerPart && /extra\s*==/.test(markerPart)) return null;

  return parseDependencyString(depPart);
}

/**
 * Parses a pyproject.toml file for runtime dependencies.
 * Supports PEP 621 `[project] dependencies` arrays and Poetry
 * `[tool.poetry.dependencies]` key-value tables (skipping optional deps).
 * When includeTests is true, also parses `[tool.poetry.dev-dependencies]` and
 * `[tool.poetry.group.<name>.dependencies]` sections.
 * Does NOT require a full TOML parser — uses a line-by-line state machine.
 * @param {string} content - raw file content
 * @param {boolean} includeTests - when true, dev and group dependency sections are
 *   also parsed in addition to the main dependencies section
 * @returns {Array<{ name: string, versionSpec: string|null }>}
 */
function parsePyprojectToml(content, includeTests = false) {
  const deps = [];
  const lines = content.split("\n");
  let section = "";
  let inDepsArray = false;
  let arrayDepth = 0;
  let arrayLines = [];

  const flushArray = () => {
    if (arrayLines.length > 0) {
      deps.push(...extractTomlArrayDeps(arrayLines.join("\n")));
      arrayLines = [];
    }
    inDepsArray = false;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();

    // Section header like [project], [[tool.poetry.dependencies]], etc.
    const sectionMatch = line.match(/^\[+([^\]]+)\]+/);
    if (sectionMatch) {
      if (inDepsArray) flushArray();
      section = sectionMatch[1].trim();
      continue;
    }

    // Collect lines inside a multiline array
    if (inDepsArray) {
      arrayLines.push(rawLine);
      arrayDepth = tomlArrayDepthAfterLine(rawLine, arrayDepth);
      if (arrayDepth === 0) flushArray();
      continue;
    }

    // ── PEP 621: [project] ──────────────────────────────────────────────────
    if (section === "project" && /^dependencies\s*=/.test(line)) {
      const after = line.slice(line.indexOf("=") + 1).trim();
      if (after.startsWith("[")) {
        const depth = tomlArrayDepthAfterLine(after, 0);
        if (depth === 0) {
          deps.push(...extractTomlArrayDeps(after));
        } else {
          inDepsArray = true;
          arrayDepth = depth;
          arrayLines = [after];
        }
      }
      continue;
    }

    // ── Poetry: [tool.poetry.dependencies] and, when includeTests, dev/group sections
    const isPoetryDeps =
      section === "tool.poetry.dependencies" ||
      (includeTests &&
        (section === "tool.poetry.dev-dependencies" ||
          /^tool\.poetry\.group\.[^.]+\.dependencies$/.test(section)));
    if (isPoetryDeps) {
      if (line.startsWith("#") || !line.includes("=")) continue;
      const eqIdx = line.indexOf("=");
      const pkgName = line.slice(0, eqIdx).trim();
      if (!pkgName || pkgName === "python") continue;

      const value = line.slice(eqIdx + 1).trim();

      if (value.startsWith('"') || value.startsWith("'")) {
        const raw = value.replace(/^["']|["']$/g, "");
        const spec = normalizePoetrySpec(raw);
        deps.push({ name: pkgName, versionSpec: spec });
        continue;
      }

      if (value.startsWith("{")) {
        // Inline table: {version = "^1.0", optional = true}
        if (/optional\s*=\s*true/i.test(value)) continue; // skip optional deps
        const vm = value.match(/version\s*=\s*["']([^"']+)["']/);
        const spec = vm ? normalizePoetrySpec(vm[1]) : null;
        deps.push({ name: pkgName, versionSpec: spec });
      }
    }
  }

  if (inDepsArray) flushArray();
  return deps;
}

/**
 * Parses a setup.cfg file for runtime dependencies listed under `[options] install_requires`.
 * The value is a multi-line list (one dep per line after the `=`).
 * @param {string} content - raw file content
 * @returns {Array<{ name: string, versionSpec: string|null }>}
 */
function parseSetupCfg(content) {
  const deps = [];
  const lines = content.split("\n");
  let inInstallRequires = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();

    // Detect any new section header
    if (/^\[.+\]$/.test(line)) {
      inInstallRequires = false;
      continue;
    }

    if (/^install_requires\s*=/.test(line)) {
      inInstallRequires = true;
      // Inline deps on the same line as the key
      const after = line.slice(line.indexOf("=") + 1).trim();
      if (after) {
        const dep = parseDependencyString(after);
        if (dep) deps.push(dep);
      }
      continue;
    }

    if (inInstallRequires) {
      // Continuation lines start with whitespace in setup.cfg
      if (rawLine.match(/^\s+\S/)) {
        const dep = parseDependencyString(line);
        if (dep) deps.push(dep);
      } else {
        inInstallRequires = false;
      }
    }
  }

  return deps;
}

/**
 * Parses a Pipfile (TOML format) for dependencies listed under `[packages]`.
 * Values are either `"*"` (any version), a version string like `">=2.0"`,
 * or an inline table like `{version = ">=2.0", extras = [...]}`.
 * When includeTests is true, `[dev-packages]` entries are also included.
 * @param {string} content - raw file content
 * @param {boolean} includeTests - when true, [dev-packages] is parsed in addition
 *   to [packages]
 * @returns {Array<{ name: string, versionSpec: string|null }>}
 */
function parsePipfile(content, includeTests = false) {
  const deps = [];
  const lines = content.split("\n");
  /**
   * True while the parser is positioned inside a dependency section
   * ([packages], or [dev-packages] when includeTests is true).
   * Lines are only parsed as deps when this flag is set.
   */
  let inDepSection = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (/^\[.+\]$/.test(line)) {
      inDepSection = line === "[packages]" || (includeTests && line === "[dev-packages]");
      continue;
    }

    if (!inDepSection || line.startsWith("#") || !line.includes("=")) continue;

    const eqIdx = line.indexOf("=");
    const pkgName = line.slice(0, eqIdx).trim();
    if (!pkgName) continue;

    const value = line.slice(eqIdx + 1).trim();

    if (value.startsWith('"') || value.startsWith("'")) {
      const raw = value.replace(/^["']|["']$/g, "").trim();
      const spec = raw === "*" ? null : raw;
      deps.push({ name: pkgName, versionSpec: spec });
      continue;
    }

    if (value.startsWith("{")) {
      const vm = value.match(/version\s*=\s*["']([^"']+)["']/);
      const spec = vm ? (vm[1] === "*" ? null : vm[1]) : null;
      deps.push({ name: pkgName, versionSpec: spec });
    }
  }

  return deps;
}

/**
 * Parses a Home Assistant integration manifest.json for runtime dependencies.
 * The file is a JSON object; only the `requirements` array is read — all other
 * HA-specific fields (domain, name, codeowners, iot_class, etc.) are ignored.
 * Each entry in `requirements` is a standard pip-format string, so it is passed
 * directly through parseDependencyString.
 * @param {string} content - raw JSON file content
 * @returns {Array<{ name: string, versionSpec: string|null }>}
 */
function parseManifestJson(content) {
  const data = JSON.parse(content);
  const requirements = Array.isArray(data.requirements) ? data.requirements : [];
  return requirements.map((r) => parseDependencyString(r)).filter(Boolean);
}

/** Hostnames considered safe PyPI sources — not flagged as non-standard. */
const PYPI_HOSTS = new Set(["pypi.org", "files.pythonhosted.org"]);

/**
 * Parses a PEP 508 URL requirement (`name @ https://...`) and returns a
 * non-standard dep entry when the URL's hostname is not a known PyPI host.
 * Returns null for PyPI URLs, non-URL `@` forms, or unparseable input.
 * Only `http://` and `https://` URLs are recognised; git+https etc. that
 * contain embedded at-signs are intentionally not matched here.
 * @param {string} depStr - raw requirement line
 * @returns {{ name: string, spec: string, reason: string }|null}
 */
function parsePep508UrlRequirement(depStr) {
  if (!depStr || typeof depStr !== "string") return null;
  const trimmed = depStr.trim();
  // Must match: name @ https://...  (name as PEP 508 identifier)
  const m = trimmed.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)\s*@\s*(https?:\/\/\S+)/i);
  if (!m) return null;
  const name = m[1];
  const url = m[2];
  let hostname;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return null;
  }
  if (PYPI_HOSTS.has(hostname)) return null;
  // Cap hostname to the DNS maximum (253 chars) to avoid oversized reason strings.
  const displayHost = hostname.length > 253 ? hostname.slice(0, 253) + "…" : hostname;
  return { name, spec: `${name} @ ${url}`, reason: `direct URL install (${displayHost})` };
}

export {
  parseDependencyString,
  parseRequirementsTxtLines,
  parseRequiresDist,
  parsePyprojectToml,
  parseSetupCfg,
  parsePipfile,
  parseManifestJson,
  parsePep508UrlRequirement,
};
