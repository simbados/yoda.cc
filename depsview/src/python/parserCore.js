/**
 * Pure Python dependency-file parsers — no Node.js imports.
 * This module is intentionally free of `node:fs`, `node:path`, and any other
 * Node-only API so it can be imported unchanged in a browser context as well
 * as in Node.js. File-system operations (reading files, resolving -r includes)
 * live in parser.js which wraps this module for CLI use. Lock files are read by lockParser.js.
 *
 * A dependency has this shape:
 *   name         {string}
 *   versionSpec  {string|null} PEP 440 specifier, alternatives separated by "||"
 *   extras       {string[]}    wanted extras, only present when there are any
 *   isFromPypi   {true}        only present when the file names PyPI as its source
 *   inactive     {true}        only present when the marker does not apply to the newest
 *                              Python on 64-bit Linux (see markers.js)
 *
 * The read* functions return `{ deps, dangerousDeps, privatePkgs, sources? }`: packages to look
 * up on PyPI, packages from Git, folders or URLs, and packages from another package index. The
 * last two are never looked up, because their names may be private. `sources` are all places the
 * file names, also for packages it does not list, and `{ index }` for a private index that
 * serves all packages. After reading all files, settleSources
 * applies them to every file. `declared` are all packages a pyproject.toml or Pipfile lists,
 * wherever they come from.
 */

import { hideCredentials } from "../util/credentials.js";
import { isTable, parseToml } from "../util/toml.js";
import { markerApplies, markerCanApply, normalizeExtra } from "./markers.js";
import { normalizePackageName } from "./pypiClient.js";
import { combineSpecs, matchesSpec, parseVersion } from "./versionResolver.js";

/** Hostnames considered safe PyPI sources — not flagged as non-standard. */
const PYPI_HOSTS = new Set(["pypi.org", "files.pythonhosted.org", "pypi.python.org"]);

/**
 * Tells whether a package index is the public PyPI.
 * @param {string} url - e.g. "https://pypi.org/simple"
 * @returns {boolean}
 */
export function isPypiUrl(url) {
  try {
    return PYPI_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** Copies of PyPI and other public package indexes, which hold no private packages. */
const PUBLIC_INDEX_HOSTS = new Set([
  "data.pyg.org",
  "download.pytorch.org",
  "mirrors.aliyun.com",
  "pypi.nvidia.com",
  "pypi.tuna.tsinghua.edu.cn",
  "test.pypi.org",
]);

/**
 * Turns the address of an index that applies to all packages into a source, which settleSources
 * uses to hold back every package without a source of its own.
 * @param {unknown} url
 * @returns {Array<{ index: string }>} empty when the index is public
 */
export function indexSource(url) {
  if (typeof url !== "string" || isPypiUrl(url)) return [];
  try {
    if (PUBLIC_INDEX_HOSTS.has(new URL(url).hostname)) return [];
  } catch {
    // Not a complete address, e.g. one with a variable: who knows where it leads.
  }
  return [{ index: hideCredentials(url) }];
}

/**
 * Adds that names may be private to the note, when packages come from a file without exact
 * versions. Such a file cannot tell, because the index can be set up outside the project.
 * @param {string|null} note
 * @param {Array<{ version?: string }>} deps - packages that will be looked up
 * @returns {string|null}
 */
export function withPrivacyNote(note, deps) {
  const privacyNote =
    deps.some((dep) => !dep.version) &&
    "These files do not always say which package index is used, for example when pip's own settings name a private one. Packages without a stated source were looked up on PyPI.";
  return [note, privacyNote].filter(Boolean).join(" ") || null;
}

/**
 * Describes a package that does not come from a package index.
 * @param {string} name
 * @param {string} spec   - where it comes from, as written in the file
 * @param {string} reason
 * @returns {{ name: string, spec: string, reason: string }}
 */
export function nonRegistryDep(name, spec, reason) {
  return { name, spec: hideCredentials(spec), reason };
}

/**
 * Converts one Poetry or Pipenv version rule to PEP 440.
 *
 * Examples: "^1.2.3" → ">=1.2.3,<2" · "^0.2" → ">=0.2,<0.3" · "~1.2" → ">=1.2,<1.3"
 *           "1.2" → "==1.2" · "1.*" → "==1.*"
 *
 * @param {string} rule
 * @returns {string|null} null when it allows every version
 */
function convertVersionRule(rule) {
  if (!rule || rule === "*") return null;
  const shorthand = rule.match(/^([\^~])\s*(\S+)$/);
  if (!shorthand || rule.startsWith("~=")) return /^\d/.test(rule) ? `==${rule}` : rule;
  const [, sign, version] = shorthand;
  const { epoch, release } = parseVersion(version);
  const firstNonZero = release.findIndex((n) => n !== 0);
  // "^" keeps the first number that is not 0, "~" keeps the first two numbers.
  const keep =
    sign === "^"
      ? firstNonZero === -1
        ? release.length - 1
        : firstNonZero
      : Math.min(1, release.length - 1);
  const upper = release.slice(0, keep + 1).map((n, i) => (i === keep ? n + 1 : n));
  return `>=${version},<${epoch ? `${epoch}!` : ""}${upper.join(".")}`;
}

/**
 * Converts a Poetry or Pipenv version constraint to a PEP 440 specifier.
 * Rules are separated by commas or spaces, alternatives by "||" (or "|").
 * @param {string} spec - raw version constraint, e.g. "^1.2" or ">=1 <2 || ^3"
 * @returns {string|null} PEP 440 specifier string, or null if it means "any version"
 */
function normalizePoetrySpec(spec) {
  const alternatives = spec.split(/\|\|?/).map((part) =>
    combineSpecs(
      part
        .replace(/([\^~<>=!])[ \t]+/g, "$1")
        .split(/[,\s]+/)
        .map(convertVersionRule),
    ),
  );
  return alternatives.includes(null) ? null : alternatives.join("||");
}

/**
 * Builds a dependency, leaving out optional fields that say nothing.
 * @param {string} name
 * @param {string|null} versionSpec
 * @param {string[]} [extras]
 * @param {boolean} [isActive]
 * @returns {{ name: string, versionSpec: string|null, extras?: string[], inactive?: true }}
 */
function createDep(name, versionSpec, extras = [], isActive = true) {
  return {
    name,
    versionSpec,
    ...(extras.length > 0 && { extras }),
    ...(!isActive && { inactive: true }),
  };
}

/**
 * Splits a PEP 508 requirement into its parts.
 * Example: 'uvicorn[standard] (>=0.30) ; os_name == "nt"' →
 *   { name: "uvicorn", extras: ["standard"], spec: ">=0.30", url: null, marker: 'os_name == "nt"' }
 * @param {string} text
 * @returns {{ name: string, extras: string[], spec: string|null, url: string|null, marker: string|null }|null}
 */
function splitRequirement(text) {
  const start = text.trim().match(/^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[([^\]]*)\])?\s*/);
  if (!start) return null;
  const rest = text.trim().slice(start[0].length);
  const extras = (start[2] ?? "").split(",").map(normalizeExtra).filter(Boolean);
  if (rest.startsWith("@")) {
    // A URL may contain ";", so its marker only starts after a space.
    const at = rest.search(/\s;/);
    const url = (at === -1 ? rest.slice(1) : rest.slice(1, at)).trim();
    return { name: start[1], extras, spec: null, url, marker: at === -1 ? null : rest.slice(at + 2) };
  }
  const at = rest.indexOf(";");
  let spec = (at === -1 ? rest : rest.slice(0, at)).trim();
  if (spec.startsWith("(") && spec.endsWith(")")) spec = spec.slice(1, -1).trim();
  return {
    name: start[1],
    extras,
    spec: spec || null,
    url: null,
    marker: at === -1 ? null : rest.slice(at + 1),
  };
}

/** Requirements that are an address or a path instead of a package name. */
const LOCATION = /^(?:[a-z][a-z0-9+.-]*:|~?[^\s<>=!~;@,[(]*[/\\]|\.{1,2}(?:\[|$)|[\w.+!-]+\.(?:whl|zip|tgz|tar\.\w+)(?:[\s[;]|$))/i;

/**
 * Parses a single PEP 508 dependency string into a dependency.
 * @param {string} depStr - raw dependency string, e.g. "requests>=2.0", "click (>=7.0)"
 * @returns {{ name: string, versionSpec: string|null, extras?: string[], inactive?: true }|null}
 *   null if unparseable, or when it is an address or path (see parseNonRegistryRequirement)
 */
function parseDependencyString(depStr) {
  if (!depStr || typeof depStr !== "string" || LOCATION.test(depStr.trim())) return null;
  const parts = splitRequirement(depStr);
  if (!parts || parts.url !== null) return null;
  return createDep(parts.name, parts.spec, parts.extras, markerApplies(parts.marker));
}

/**
 * Explains where an address points to.
 * @param {string} url
 * @returns {string}
 */
function describeLocation(url) {
  const versionControl = url.match(/^(git|hg|svn|bzr)[+:@]/i)?.[1];
  if (versionControl) return `${versionControl.toLowerCase()} source`;
  if (!/^https?:/i.test(url)) return "local folder or file";
  try {
    return `direct URL install (${new URL(url).hostname.slice(0, 253)})`;
  } catch {
    return "direct URL install";
  }
}

/**
 * Reads a requirement that is installed from Git, a folder or a URL.
 *
 * Examples:
 *   "git+https://host.invalid/a/tool.git#egg=tool" → named "tool", git source
 *   "tool @ file:///opt/tool"                      → named "tool", local folder or file
 *   "."                                            → null, the project itself
 *
 * @param {string} text
 * @returns {{ name: string, spec: string, reason: string }|null}
 */
function parseNonRegistryRequirement(text) {
  const requirement = text.trim();
  if (LOCATION.test(requirement)) {
    if (/^\.[/\\]?(?:\[|$)/.test(requirement)) return null;
    const place = hideCredentials(requirement);
    const egg = place.match(/[#&?]egg=([A-Za-z0-9._-]+)/)?.[1];
    const lastPart = place.split(/[?#;[]/)[0].trim().split(/[/\\]/).filter(Boolean).at(-1) ?? "";
    const isArchive = /\.(?:whl|zip|tgz|tar\.\w+)$/i.test(lastPart);
    const fromPath = isArchive ? lastPart.split(/-\d/)[0] : lastPart.split("@")[0].replace(/\.git$/, "");
    return nonRegistryDep(egg ?? (fromPath || place), place, describeLocation(place));
  }
  const parts = splitRequirement(requirement);
  if (!parts?.url) return null;
  return nonRegistryDep(parts.name, `${parts.name} @ ${parts.url}`, describeLocation(parts.url));
}

/**
 * Reads the version from the name of a file on PyPI, so that a direct link to it can be
 * looked up like a normal package.
 * Example: "a @ https://files.pythonhosted.org/x/a-1.2-py3-none-any.whl" → a, "==1.2"
 * @param {{ name: string, extras: string[], url: string|null, marker: string|null }|null} parts
 * @returns {object|null} a dependency, or null when it is not a file on PyPI
 */
function depFromPypiFile(parts) {
  if (!parts?.url || !isPypiUrl(parts.url)) return null;
  const file = parts.url.split(/[?#]/)[0].split("/").at(-1);
  const version =
    file.match(/^[^-]+-([^-]+)-.*\.whl$/)?.[1] ??
    file.match(/-(\d[^-]*?)(?:\.tar\.\w+|\.zip)$/)?.[1] ??
    null;
  const spec = version && `==${decodeURIComponentSafe(version)}`;
  return createDep(parts.name, spec, parts.extras, markerApplies(parts.marker));
}

/**
 * Decodes "%21" and the like, leaving broken text unchanged.
 * @param {string} text
 * @returns {string}
 */
function decodeURIComponentSafe(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * Sorts requirement strings into packages from PyPI and packages from elsewhere.
 * @param {unknown[]} requirements
 * @returns {{ deps: object[], dangerousDeps: object[], privatePkgs: object[] }}
 */
function readRequirements(requirements) {
  const texts = requirements.filter((r) => typeof r === "string" && r.trim());
  const deps = [];
  const dangerousDeps = [];
  for (const text of texts) {
    const isLocation = LOCATION.test(text.trim());
    const dep =
      parseDependencyString(text) ?? (isLocation ? null : depFromPypiFile(splitRequirement(text)));
    const elsewhere = dep ? null : parseNonRegistryRequirement(text);
    if (dep) deps.push(dep);
    else if (elsewhere) dangerousDeps.push(elsewhere);
  }
  return { deps, dangerousDeps, privatePkgs: [] };
}

/**
 * Options of pip that matter here. One line can hold several. Long ones can be shortened, as
 * in "--extra-index"; no other option of a requirements file starts with these letters.
 */
const PIP_OPTION =
  /(?:^|\s)(?:(-r|--requirem[a-z]*)|(-c|--c[a-z]+)|-i|-f|--(?:ex|in|py|f)[a-z-]*)(?:\s+|=)("[^"]*"|'[^']*'|\S+)/g;

/**
 * Reads the files and package indexes named in a line of options.
 * Example: "--index-url https://a.invalid --extra-index-url=https://b.invalid" → two entries
 * @param {string} line
 * @returns {Array<{ kind: "include"|"constraint"|"index", value: string }>}
 */
function readPipOptions(line) {
  if (!line.startsWith("-")) return [];
  // A file name may contain spaces when nothing else is in the line.
  const file = line.match(/^(?:(-r|--requirement)|-c|--constraint)(?:\s+|=)?([^\s"'-].*)$/);
  if (file && !/\s-/.test(file[2])) return [{ kind: file[1] ? "include" : "constraint", value: file[2].trim() }];
  // "-ihttps://…" and "-rfile.txt" need no space.
  const spaced = line.replace(/(^|\s)(-[rcif])(?=[^\s=-])/g, "$1$2 ");
  return [...spaced.matchAll(PIP_OPTION)].map(([, include, constraint, value]) => ({
    kind: include ? "include" : constraint ? "constraint" : "index",
    value: value.replace(/^["']|["']$/g, ""),
  }));
}

/**
 * Splits requirements.txt content into its entries. Comments are removed, lines that end
 * with a backslash are joined, and options such as `--hash` after a requirement are cut off.
 * @param {string} content
 * @returns {Array<{ kind: "include"|"constraint"|"index"|"requirement", value: string }>}
 *   "index" is a place to take all packages from; other options are left out
 */
function readRequirementsLines(content) {
  const lines = [];
  let started = "";
  for (const line of content.split(/\r?\n/)) {
    // As in pip, a comment line is not continued.
    if (!/^\s*#/.test(line) && /\\[ \t]*$/.test(line)) {
      started += `${line.slice(0, line.lastIndexOf("\\"))} `;
    } else {
      lines.push(started + line);
      started = "";
    }
  }
  return [...lines, started].flatMap((rawLine) => {
    const padded = ` ${rawLine}`;
    const comment = padded.search(/\s#/);
    const line = (comment === -1 ? padded : padded.slice(0, comment)).trim();
    const options = readPipOptions(line);
    const editable = line.match(/^(?:-e|--editable)(?:\s+|=)(\S.*)$/);
    if (editable) {
      // "-e" always takes an address or a folder, also when it looks like a package name.
      const place = editable[1].split(/\s--?[a-zA-Z]/)[0].trim();
      const isPlain = !LOCATION.test(place) && !splitRequirement(place)?.url;
      return [...options, { kind: "requirement", value: isPlain ? `./${place}` : place }];
    }
    if (!line || line.startsWith("-")) return options;
    const option = line.search(/\s--?[a-zA-Z]/);
    return [{ kind: "requirement", value: option === -1 ? line : line.slice(0, option) }];
  });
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
 * @returns {{
 *   deps: Array<{ name: string, versionSpec: string|null }>,
 *   dangerousDeps: Array<{ name: string, spec: string, reason: string }>,
 *   skippedIncludes: string[],
 *   sources: Array<{ index: string }>
 * }}
 */
function parseRequirementsTxtLines(content) {
  const lines = readRequirementsLines(content);
  const valuesOf = (kind) => lines.filter((l) => l.kind === kind).map((l) => l.value);
  const { deps, dangerousDeps } = readRequirements(valuesOf("requirement"));
  const sources = valuesOf("index").flatMap(indexSource);
  return { deps, dangerousDeps, skippedIncludes: valuesOf("include"), sources };
}

/**
 * Parses a PEP 508 requires_dist entry from PyPI into a dependency.
 * Returns null for requirements of extras that nobody asked for (e.g. `pytest; extra == "test"`)
 * and for direct URLs.
 * @param {string} dep - raw requires_dist string from PyPI JSON API
 * @param {Set<string>} [extras] - normalised names of the wanted extras
 * @returns {{ name: string, versionSpec: string|null, extras?: string[], inactive?: true }|null}
 */
function parseRequiresDist(dep, extras = new Set()) {
  if (!dep || typeof dep !== "string") return null;
  const parts = splitRequirement(dep);
  if (!parts || parts.url !== null || !markerCanApply(parts.marker, extras)) return null;
  return createDep(parts.name, parts.spec, parts.extras, markerApplies(parts.marker, extras));
}

/**
 * Merges dependencies that are listed more than once, e.g. in several files.
 * Packages are keyed by their PEP 503-normalised name. All rules for a package must hold,
 * except those whose marker does not apply when there are others that do. Locked packages
 * (with a `version`) are only merged when name and version are the same.
 * The first occurrence's original name casing is preserved. Does not mutate the input.
 * @param {Array<object>} allDeps
 * @returns {Array<object>}
 */
function mergePythonDeps(allDeps) {
  const groups = new Map();
  for (const dep of allDeps) {
    const name = normalizePackageName(dep.name);
    const key = dep.version ? `${name}@${dep.version}` : name;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(dep);
  }
  return [...groups.values()].map((group) => {
    if (group.length === 1) return group[0];
    if (group[0].version) {
      return {
        ...group[0],
        ...(group.some((d) => d.direct !== undefined) && { direct: group.some((d) => d.direct) }),
        ...(group.some((d) => d.dependencies) && {
          dependencies: [...new Set(group.flatMap((d) => d.dependencies ?? []))],
        }),
      };
    }
    const active = group.filter((d) => !d.inactive);
    const inactiveSpecs = group.map((d) => d.versionSpec);
    const spec = active.length
      ? combineSpecs(active.map((d) => d.versionSpec))
      : inactiveSpecs.includes(null)
        ? null
        : inactiveSpecs.join("||");
    const extras = [...new Set(group.flatMap((d) => d.extras ?? []))];
    return {
      ...createDep(group[0].name, spec, extras, active.length > 0),
      ...(group.some((d) => d.isFromPypi) && { isFromPypi: true }),
    };
  });
}

/**
 * Reads where a package comes from when that is not the default index.
 * Understands the tables of Poetry, uv (`tool.uv.sources`) and Pipenv.
 * @param {string} name
 * @param {object} table - e.g. { git: "https://…", rev: "abc" } or { index: "corp" }
 * @param {Map<string, string>} indexUrls - index name → URL
 * @returns {{ dangerous: object }|{ privatePkg: { name: string, url: string } }|null} null for PyPI
 */
export function readSource(name, table, indexUrls) {
  const text = (key) => (typeof table[key] === "string" ? table[key] : null);
  const versionControl = ["git", "hg", "svn", "bzr"].find(text);
  if (versionControl) {
    const address = text(versionControl);
    const revision = text("rev") ?? text("ref") ?? text("tag") ?? text("branch");
    const spec = revision ? `${address}@${revision}` : address;
    return { dangerous: nonRegistryDep(name, spec, `${versionControl} source`) };
  }
  const folder = text("path");
  if (folder) return { dangerous: nonRegistryDep(name, folder, "local folder or file") };
  const url = text("url") ?? text("file");
  if (url) {
    const parts = splitRequirement(`${name} @ ${url}`);
    if (parts && isPypiUrl(url)) return null;
    return { dangerous: nonRegistryDep(name, url, describeLocation(url)) };
  }
  if (table.workspace === true) {
    return { dangerous: nonRegistryDep(name, "workspace", "part of this project (workspace)") };
  }
  const index = text("index") ?? text("source");
  if (!index) return null;
  // The file can use the name "pypi" for an index of its own.
  if (!indexUrls.has(index) && index.toLowerCase() === "pypi") return null;
  const address = indexUrls.get(index) ?? index;
  return isPypiUrl(address) ? null : { privatePkg: { name, url: hideCredentials(address) } };
}

/**
 * Collects the names and addresses of the package indexes set up in a file.
 * @param {unknown} list - array of tables with `name` and `url`
 * @returns {Map<string, string>}
 */
export function readIndexUrls(list) {
  return new Map(
    (Array.isArray(list) ? list : [])
      .filter((entry) => typeof entry?.name === "string" && typeof entry.url === "string")
      .map(({ name, url }) => [name, url]),
  );
}

/**
 * Collects the sources given in a table of packages, whether or not the packages are listed.
 * @param {unknown} table - package name → options, or a list of options
 * @param {Map<string, string>} indexUrls
 * @returns {Array<{ dangerous: object }|{ privatePkg: object }>}
 */
function readTableSources(table, indexUrls) {
  return Object.entries(isTable(table) ? table : {}).flatMap(([name, value]) =>
    (Array.isArray(value) ? value : [value])
      .filter(isTable)
      .flatMap((options) => readSource(name, options, indexUrls) ?? []),
  );
}

/**
 * Lists everything a result says about packages from elsewhere.
 * @param {{ dangerousDeps?: object[], privatePkgs?: object[], sources?: object[] }} part
 * @returns {Array<{ dangerous: object }|{ privatePkg: object }>}
 */
function sourcesOf({ dangerousDeps = [], privatePkgs = [], sources = [] }) {
  return [
    ...dangerousDeps.map((dangerous) => ({ dangerous })),
    ...privatePkgs.map((privatePkg) => ({ privatePkg })),
    ...sources,
  ];
}

/** Tables whose `url` is a package index, and single settings that name one. */
const INDEX_TABLE = /^\s*\[\[?\s*(?:source|package\.source|tool\.(?:uv\.index|(?:poetry|pdm)\.source|rye\.sources))\s*\]/;
const INDEX_SETTING =
  /(?:^\s*(?:extra-)?index-url\s*=\s*\[?|^\s*"url"\s*:|[{,]\s*registry\s*=)\s*["']([^"']+)["']/;

/**
 * Finds sources in a damaged file, so that its private names are still not looked up.
 * Only looks at single lines such as `tool = { git = "…" }`, `"tool @ git+https://…"` and the
 * address of a package index.
 * @param {string} content
 * @returns {Array<{ dangerous: object }|{ index: string }>}
 */
function guessSources(content) {
  let isIndexTable = false;
  return content.split(/\r?\n/).flatMap((rawLine) => {
    if (rawLine.length > 500) return [];
    // Long runs of spaces would make the searches below slow.
    const line = rawLine.replace(/\s+/g, " ");
    if (/^\s*\[/.test(line)) isIndexTable = INDEX_TABLE.test(line);
    const index = (isIndexTable && line.match(/^\s*url\s*=\s*["']([^"']+)/)) || line.match(INDEX_SETTING);
    if (index) return indexSource(index[1]);
    const table = line.match(/^\s*["']?([A-Za-z0-9][\w.-]*)["']?\s*=\s*\[?\s*\{/);
    const isElsewhere =
      table && /[{,\s](?:git|hg|svn|bzr|path|url|file|index|source|workspace)\s*=/.test(line);
    const address = line.includes("@") && line.match(/^[\s"'\w=[-]*?([A-Za-z0-9][\w.-]{0,100})\s*(?:\[[^\]]*\])?\s*@\s*[a-z][a-z+]*:/i);
    const name = isElsewhere ? table[1] : address && address[1];
    return name ? [{ dangerous: nonRegistryDep(name, "unknown", "from a file that could not be read") }] : [];
  });
}

/**
 * Holds packages back that any of the files takes from Git, a folder, a URL or a private index,
 * so that a file naming only the package does not lead to a lookup on PyPI. Packages from a
 * lock file are kept, because it says itself where each one comes from.
 * When a file names a private index for all packages, nobody can tell which of them come from
 * there, so all are held back.
 * @param {Array<{ deps: object[], dangerousDeps?: object[], privatePkgs?: object[], sources?: object[] }>} parts
 * @returns {{ deps: object[], dangerousDeps: object[], privatePkgs: object[] }}
 */
function settleSources(parts) {
  const { deps, dangerousDeps, privatePkgs } = joinParts(parts);
  const keyOf = (dep) => normalizePackageName(dep.name);
  const listed = new Set([...dangerousDeps, ...privatePkgs].map(keyOf));
  const sources = new Map();
  const allSources = parts.flatMap((part) => part.sources ?? []);
  const index = allSources.find((source) => source.index)?.index;
  for (const source of allSources) {
    if (source.index) continue;
    const key = keyOf(source.dangerous ?? source.privatePkg);
    if (!sources.has(key)) sources.set(key, source);
  }
  const fromPypi = new Set(deps.filter((dep) => dep.isFromPypi).map(keyOf));
  const isHeldBack = (dep) =>
    !dep.version && ((index && !fromPypi.has(keyOf(dep))) || listed.has(keyOf(dep)) || sources.has(keyOf(dep)));
  const heldBack = new Map(deps.filter(isHeldBack).map((dep) => [keyOf(dep), dep.name]));
  const added = [...heldBack]
    .filter(([key]) => !listed.has(key))
    .map(([key, name]) => sources.get(key) ?? { privatePkg: { name, url: index } });
  return {
    deps: mergePythonDeps(deps.filter((dep) => !isHeldBack(dep))),
    dangerousDeps: [...dangerousDeps, ...added.flatMap((s) => s.dangerous ?? [])],
    privatePkgs: [...privatePkgs, ...added.flatMap((s) => s.privatePkg ?? [])],
  };
}

/**
 * Lists every package a manifest declares, wherever it comes from. A lock file says that itself.
 * @param {Array<{ deps: object[], dangerousDeps: object[], privatePkgs: object[] }>} parts
 * @returns {Array<{ name: string, extras?: string[] }>}
 */
function declaredIn(parts) {
  const { deps, dangerousDeps, privatePkgs } = joinParts(parts);
  return [...deps, ...dangerousDeps, ...privatePkgs];
}

/**
 * Reads a table of packages as written by Poetry and Pipenv.
 * @param {unknown} table - package name → version rule, options, or a list of options
 * @param {Map<string, string>} indexUrls
 * @returns {{ deps: object[], dangerousDeps: object[], privatePkgs: object[] }}
 */
function readPackageTable(table, indexUrls) {
  const deps = [];
  const dangerousDeps = [];
  const privatePkgs = [];
  for (const [name, value] of Object.entries(isTable(table) ? table : {})) {
    for (const entry of Array.isArray(value) ? value : [value]) {
      const options = isTable(entry) ? entry : { version: entry };
      if (options.optional === true) continue;
      const source = readSource(name, options, indexUrls);
      if (source?.dangerous) dangerousDeps.push(source.dangerous);
      else if (source) privatePkgs.push(source.privatePkg);
      else {
        const isActive =
          markerApplies(typeof options.markers === "string" ? options.markers : null) &&
          (typeof options.python !== "string" ||
            matchesSpec("3.99", normalizePoetrySpec(options.python)));
        const spec = typeof options.version === "string" ? normalizePoetrySpec(options.version) : null;
        const extras = Array.isArray(options.extras) ? options.extras.map((e) => normalizeExtra(String(e))) : [];
        // "source" and "index" name PyPI here, or readSource would have found another place.
        const isFromPypi = Boolean(options.source ?? options.index);
        deps.push({ ...createDep(name, spec, extras, isActive), ...(isFromPypi && { isFromPypi }) });
      }
    }
  }
  return { deps, dangerousDeps, privatePkgs };
}

/**
 * Joins the results of several read functions.
 * @param {Array<{ deps: object[], dangerousDeps: object[], privatePkgs: object[] }>} parts
 * @returns {{ deps: object[], dangerousDeps: object[], privatePkgs: object[] }}
 */
function joinParts(parts) {
  return {
    deps: parts.flatMap((p) => p.deps),
    dangerousDeps: parts.flatMap((p) => p.dangerousDeps ?? []),
    privatePkgs: parts.flatMap((p) => p.privatePkgs ?? []),
  };
}

/**
 * Reads the dependencies of a pyproject.toml: PEP 621 `[project]`, Poetry and uv.
 * Optional dependencies are left out. Development groups are read when includeTests is true.
 * Sources set in `[tool.uv.sources]` or by Poetry decide where a package comes from.
 * @param {string} content - raw file content
 * @param {boolean} [includeTests=false]
 * @returns {{ deps: object[], dangerousDeps: object[], privatePkgs: object[] }}
 * @throws {Error} when the file is not valid TOML
 */
function readPyprojectToml(content, includeTests = false) {
  const { project, tool, "dependency-groups": groups } = parseToml(content);
  const poetry = isTable(tool?.poetry) ? tool.poetry : {};
  const uv = isTable(tool?.uv) ? tool.uv : {};
  const list = (value) => (Array.isArray(value) ? value : []);
  const tables = (value) => Object.values(isTable(value) ? value : {});

  const requirements = [
    ...list(project?.dependencies),
    ...(includeTests ? [...tables(groups).flatMap(list), ...list(uv["dev-dependencies"])] : []),
  ];
  const { python, ...poetryDeps } = isTable(poetry.dependencies) ? poetry.dependencies : {};
  void python;
  const devTables = [
    poetry["dev-dependencies"],
    ...tables(poetry.group).map((group) => group?.dependencies),
  ];
  const poetryTables = [poetryDeps, ...(includeTests ? devTables : [])];
  const poetryIndexes = readIndexUrls(poetry.source);
  const uvIndexes = readIndexUrls(uv.index);
  // Packages that `[tool.uv.sources]` assigns to PyPI, also when other indexes are set up.
  const fromPypi = new Set(
    Object.entries(isTable(uv.sources) ? uv.sources : {})
      .filter(([name, value]) =>
        [value].flat().every((options) => isTable(options) && options.index && !readSource(name, options, uvIndexes)),
      )
      .map(([name]) => normalizePackageName(name)),
  );
  const listed = readRequirements(requirements);
  const parts = [
    {
      ...listed,
      deps: listed.deps.map((dep) =>
        fromPypi.has(normalizePackageName(dep.name)) ? { ...dep, isFromPypi: true } : dep,
      ),
    },
    ...poetryTables.map((table) => readPackageTable(table, poetryIndexes)),
  ];

  // A source given for a package also applies where another table or file only names it.
  const unread = [
    ...tables(project?.["optional-dependencies"]),
    ...tables(groups),
    uv["dev-dependencies"],
    uv["override-dependencies"],
    uv["constraint-dependencies"],
  ];
  const sources = [
    ...readTableSources(uv.sources, uvIndexes),
    // Indexes marked "explicit" only serve packages that name them.
    ...list(uv.index).filter((entry) => entry?.explicit !== true).flatMap((entry) => indexSource(entry?.url)),
    ...[uv["index-url"], ...list(uv["extra-index-url"]), ...list(uv["find-links"])].flatMap(indexSource),
    ...[uv.pip?.["index-url"], ...list(uv.pip?.["extra-index-url"]), ...list(uv.pip?.["find-links"])].flatMap(indexSource),
    ...list(poetry.source).filter((entry) => entry?.priority !== "explicit").flatMap((entry) => indexSource(entry?.url)),
    ...[...list(tool?.pdm?.source), ...list(tool?.rye?.sources)].flatMap((entry) => indexSource(entry?.url)),
    ...sourcesOf(readRequirements(unread.flatMap(list))),
    ...[poetryDeps, ...devTables].flatMap((table) => readTableSources(table, poetryIndexes)),
  ];
  return { ...settleSources([...parts, { deps: [], sources }]), sources, declared: declaredIn(parts) };
}

/**
 * Reads the runtime dependencies listed under `[options] install_requires` in a setup.cfg.
 * The value is a multi-line list (one dep per line after the `=`).
 * @param {string} content - raw file content
 * @returns {{ deps: object[], dangerousDeps: object[], privatePkgs: object[], sources: object[], note: string|null }}
 */
function readSetupCfg(content) {
  const requirements = [];
  let inInstallRequires = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("#") || line.startsWith(";")) continue;
    const start = rawLine.match(/^install_requires\s*=(.*)$/);
    if (start) {
      inInstallRequires = true;
      requirements.push(start[1]);
    } else if (inInstallRequires && /^\s+\S/.test(rawLine)) {
      requirements.push(line);
    } else if (line) {
      inInstallRequires = false;
    }
  }

  // Also in parts that are not read, such as extras: "docs = tool @ git+https://…".
  const addresses = content
    .split(/\r?\n/)
    .map((line) => line.replace(/^[\w.-]+\s*=/, "").trim())
    .filter((text) => text.includes("://") && !/^[#;]/.test(text));
  // "file: requirements.txt" names another file, which is not followed.
  const isPointer = (text) => /^\s*(?:file|attr):/.test(text);
  return {
    ...readRequirements(requirements.filter((text) => !isPointer(text))),
    sources: [
      ...sourcesOf(readRequirements(addresses)),
      ...[...content.matchAll(/^(?:index_url|find_links)[ \t]*=[ \t]*(\S+)/gm)].flatMap((match) => indexSource(match[1])),
    ],
    note: requirements.some(isPointer)
      ? "setup.cfg takes its dependencies from another file, which was not read."
      : null,
  };
}

/**
 * Reads a Pipfile: `[packages]` and, when includeTests is true, `[dev-packages]`.
 * @param {string} content - raw file content
 * @param {boolean} [includeTests=false]
 * @returns {{ deps: object[], dangerousDeps: object[], privatePkgs: object[] }}
 * @throws {Error} when the file is not valid TOML
 */
function readPipfile(content, includeTests = false) {
  const data = parseToml(content);
  const indexUrls = readIndexUrls(data.source);
  const parts = [data.packages, includeTests ? data["dev-packages"] : null].map((table) =>
    readPackageTable(table, indexUrls),
  );
  const sources = [
    ...[data.packages, data["dev-packages"]].flatMap((table) => readTableSources(table, indexUrls)),
    ...[...indexUrls.values()].flatMap(indexSource),
  ];
  return { ...settleSources([...parts, { deps: [], sources }]), sources, declared: declaredIn(parts) };
}

/**
 * Reads the `requirements` of a Home Assistant integration manifest.json. All other
 * HA-specific fields (domain, name, codeowners, iot_class, etc.) are ignored.
 * @param {string} content - raw JSON file content
 * @returns {{ deps: object[], dangerousDeps: object[], privatePkgs: object[] }}
 */
function readManifestJson(content) {
  const data = JSON.parse(content);
  return readRequirements(Array.isArray(data.requirements) ? data.requirements : []);
}

export {
  mergePythonDeps,
  settleSources,
  sourcesOf,
  guessSources,
  normalizePoetrySpec,
  parseDependencyString,
  parseNonRegistryRequirement,
  readRequirements,
  readRequirementsLines,
  readPyprojectToml,
  readSetupCfg,
  readPipfile,
  readManifestJson,
  parseRequirementsTxtLines,
  parseRequiresDist,
};
