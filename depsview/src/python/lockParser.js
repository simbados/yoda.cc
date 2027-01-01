/**
 * Reads uv.lock, poetry.lock and Pipfile.lock.
 *
 * All three list exact versions, so nothing has to be resolved. uv.lock also names the
 * project itself, which tells which packages are direct. For the other two that comes from
 * the pyproject.toml or Pipfile next to them, when it is available.
 *
 * Packages have this shape:
 *   name, version  {string}
 *   direct         {boolean}  missing when the direct dependencies are unknown
 *   dependencies   {string[]} package ids, see util/dependencyPaths.js; missing when the
 *                             file does not record who needs whom (Pipfile.lock)
 *
 * Browser-safe: no Node.js imports.
 */

import { hideCredentials } from "../util/credentials.js";
import { packageId } from "../util/dependencyPaths.js";
import { isTable, parseToml } from "../util/toml.js";
import { markerCanApply, normalizeExtra } from "./markers.js";
import {
  indexSource,
  isPypiUrl,
  mergePythonDeps,
  nonRegistryDep,
  parseDependencyString,
  readIndexUrls,
  readManifestJson,
  readPipfile,
  readPyprojectToml,
  readSetupCfg,
  readSource,
} from "./parserCore.js";
import { normalizePackageName } from "./pypiClient.js";

/** How many versions of one package a lock file may hold. */
const MAX_VERSIONS = 200;

/** Returns the value when it is an array, else an empty one. */
const listOf = (value) => (Array.isArray(value) ? value : []);
/** Returns the entries of a table, or none when it is not a table. */
const entriesOf = (value) => Object.entries(isTable(value) ? value : {});

/**
 * Remembers the result of a function for each object, because extras are asked for one by one.
 * @template T
 * @param {(entry: object) => T} read
 * @returns {(entry: object) => T}
 */
function remember(read) {
  const known = new WeakMap();
  return (entry) => {
    if (!known.has(entry)) known.set(entry, read(entry));
    return known.get(entry);
  };
}

/**
 * Walks a lock file from the direct dependencies, following only wanted extras.
 *
 * @param {Array<{ entry: object, extras: string[] }>} starts - what the project needs
 * @param {(entry: object, extra: string|null) => Array<{ entry: object, extras: string[] }>} needsOf
 *   the needs of a package itself (null) or of one of its extras
 * @returns {Map<object, Set<object>>} each reachable entry → the entries it needs
 */
function walkLock(starts, needsOf) {
  const links = new Map();
  const seen = new Map();
  const queue = [...starts];
  // The queue grows while it is read.
  for (const { entry, extras } of queue) {
    if (!links.has(entry)) {
      links.set(entry, new Set());
      seen.set(entry, new Set());
    }
    for (const part of [null, ...extras]) {
      if (seen.get(entry).has(part)) continue;
      seen.get(entry).add(part);
      for (const need of needsOf(entry, part)) {
        if (need.entry !== entry) links.get(entry).add(need.entry);
        queue.push(need);
      }
    }
  }
  return links;
}

/**
 * Builds the note about packages that are in the lock file but not in the list.
 * @param {number} count
 * @returns {string|null}
 */
function leftOutNote(count) {
  if (count === 0) return null;
  const subject = count === 1 ? "1 locked package is" : `${count} locked packages are`;
  return `${subject} left out, because only development groups or optional extras need ${count === 1 ? "it" : "them"}.`;
}

/**
 * Turns reachable lock entries into the parser result.
 * @param {Map<object, Set<object>>} links - from walkLock
 * @param {Set<object>|null} direct - direct entries, null when unknown
 * @param {(entry: object) => { dangerous?: object, privatePkg?: object }|null} sourceOf - null for PyPI
 * @returns {{ deps: object[], dangerousDeps: object[], privatePkgs: object[], hidesPaths: boolean }}
 *   `hidesPaths` tells that a package from elsewhere needs others
 */
function collectPackages(links, direct, sourceOf) {
  const idOf = ({ name, version }) => packageId(name, version);
  const deps = [];
  const dangerousDeps = [];
  const privatePkgs = [];
  let hidesPaths = false;
  for (const [entry, needs] of links) {
    const source = sourceOf(entry);
    if (source && needs.size > 0) hidesPaths = true;
    if (source?.dangerous) dangerousDeps.push(source.dangerous);
    else if (source?.privatePkg) privatePkgs.push(source.privatePkg);
    else {
      deps.push({
        name: entry.name,
        version: entry.version,
        ...(direct && { direct: direct.has(entry) }),
        dependencies: [...needs].map(idOf),
      });
    }
  }
  return { deps: mergePythonDeps(deps), dangerousDeps, privatePkgs, hidesPaths };
}

/** Shown when some links are missing. */
const PATHS_NOTE =
  "Packages that are not on PyPI are left out of the dependency paths, so some paths are missing.";

/**
 * Finishes a lock file result with its notes.
 * @param {ReturnType<collectPackages>} collected
 * @param {string|null} note
 * @returns {{ deps: object[], dangerousDeps: object[], privatePkgs: object[], note: string|null }}
 */
function withNotes({ hidesPaths, ...packages }, note) {
  return { ...packages, note: [note, hidesPaths && PATHS_NOTE].filter(Boolean).join(" ") || null };
}

/**
 * Lists the packages of a lock file by normalised name.
 * @param {object} data - parsed lock file
 * @returns {{ entries: object[], byName: Map<string, object[]> }}
 */
function indexPackages(data) {
  const entries = listOf(data.package).filter((p) => isTable(p) && typeof p.name === "string");
  const byName = new Map();
  for (const entry of entries) {
    const key = normalizePackageName(entry.name);
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(entry);
    // Real files hold a handful. Far more would only make the page hang.
    if (byName.get(key).length > MAX_VERSIONS) throw new Error(`Too many versions of ${key}`);
  }
  return { entries, byName };
}

/** Decodes "%2B" and the like; text that is not encoded properly stays as it is. */
function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Real file names are far shorter. */
const MAX_FILE_NAME = 300;

/** What follows the name in a source archive: a version such as "1.0", "2!1.0rc1" or "1.0.post2". */
const ARCHIVE_VERSION =
  /^v?(?:\d+!)?\d+(?:\.\d+)*(?:[-_.]?(?:alpha|beta|preview|pre|rc|a|b|c)[-_.]?\d*)?(?:-\d+|[-_.]?(?:post|rev|r)[-_.]?\d*)?(?:[-_.]?dev[-_.]?\d*)?(?:\+[a-z0-9._-]+)?$/;

/**
 * Reads the package name from a file name on PyPI.
 * Examples: "a_b-1.0-py3-none-any.whl" → "a-b", "A.b-1.0.tar.gz" → "a-b"
 * @param {string} file
 * @param {{ name: string, version?: string }} entry - its own name and version are tried
 *   first, because "a-2-1.tar.gz" can be version 1 of "a-2" or version 2-1 of "a"
 * @returns {string|null} normalised name, null when it cannot be told
 */
function packageOfFile(file, { name, version }) {
  if (file.length > MAX_FILE_NAME) return null;
  if (file.endsWith(".whl")) return normalizePackageName(file.split("-")[0]);
  const base = file.toLowerCase().replace(/\.(?:tar(?:\.\w+)?|t[bgx]z2?|zip|egg)$/, "");
  if (normalizePackageName(base) === normalizePackageName(`${name}-${version}`)) return normalizePackageName(name);
  for (let at = base.indexOf("-"); at > 0; at = base.indexOf("-", at + 1)) {
    if (ARCHIVE_VERSION.test(base.slice(at + 1))) return normalizePackageName(base.slice(0, at));
  }
  return null;
}

/**
 * Checks that the files of a uv.lock entry belong to the package. Their names start with it:
 * "a_b-1.0-py3-none-any.whl" or "a-b-1.0.tar.gz".
 * @param {{ name: string, sdist?: object, wheels?: object[] }} entry
 * @returns {{ dangerous: object }|null} null when they do
 */
function findSwappedFile(entry) {
  const expected = normalizePackageName(entry.name);
  for (const { url } of [entry.sdist, ...listOf(entry.wheels)].filter(isTable)) {
    if (typeof url !== "string" || !url) continue;
    const actual = packageOfFile(safeDecode(url.split(/[?#]/)[0].split("/").at(-1)), entry);
    if (actual === expected) continue;
    const reason = `address belongs to another package: ${actual ?? "unknown"}`;
    return { dangerous: { ...nonRegistryDep(entry.name, url, reason), isSwapped: true } };
  }
  return null;
}

/**
 * Reads a uv.lock.
 * @param {string} content
 * @param {boolean} includeTests - true to include development groups
 * @returns {{ deps: object[], dangerousDeps: object[], privatePkgs: object[], note: string|null, sources: object[], coveredFolders: string[] }}
 *   `coveredFolders` are the project folders this file locks, relative to it
 */
function readUvLock(content, includeTests) {
  const data = parseToml(content);
  const { entries, byName } = indexPackages(data);
  const memberNames = new Set(listOf(data.manifest?.members).map((n) => normalizePackageName(String(n))));
  const folderOf = ({ source }) => source?.virtual ?? source?.editable ?? source?.directory ?? null;
  const isMember = (entry) =>
    folderOf(entry) === "." || (folderOf(entry) !== null && memberNames.has(normalizePackageName(entry.name)));
  const members = entries.filter(isMember);

  /** Finds the entries a dependency refers to. Several fit when they depend on the system. */
  const resolve = (references) =>
    listOf(references)
      .filter((ref) => typeof ref?.name === "string")
      .flatMap((ref) =>
        (byName.get(normalizePackageName(ref.name)) ?? [])
          .filter((entry) => !ref.version || entry.version === ref.version)
          .map((entry) => ({ entry, extras: listOf(ref.extra).map((e) => normalizeExtra(String(e))) })),
      );
  const extrasOf = remember(
    (entry) =>
      new Map(entriesOf(entry["optional-dependencies"]).map(([k, refs]) => [normalizeExtra(k), refs])),
  );
  const needsOf = (entry, extra) =>
    resolve(extra === null ? entry.dependencies : extrasOf(entry).get(extra));

  // Members can need each other, with extras. Those needs are part of the project, too.
  const memberStarts = [...members.map((entry) => ({ entry, extras: [] }))];
  if (includeTests) {
    memberStarts.push(
      ...members.flatMap((m) => entriesOf(m["dev-dependencies"]).flatMap(([, refs]) => resolve(refs))),
      // Groups of a workspace without a package of its own.
      ...entriesOf(data.manifest?.["dependency-groups"]).flatMap(([, refs]) => resolve(refs)),
    );
  }
  const links = walkLock(memberStarts, needsOf);
  const direct = new Set([
    ...memberStarts.map((s) => s.entry),
    ...members.flatMap((m) => [...(links.get(m) ?? [])]),
  ]);
  const thirdParty = new Map([...links].filter(([entry]) => !isMember(entry)));

  /** Tells where an entry comes from, or null for PyPI. */
  const sourceOf = (entry) => {
    const { name, source = {} } = entry;
    if (typeof source.registry === "string") {
      if (isPypiUrl(source.registry)) return findSwappedFile(entry);
      return { privatePkg: { name, url: hideCredentials(source.registry) } };
    }
    if (typeof source.git === "string") return { dangerous: nonRegistryDep(name, source.git, "git source") };
    if (typeof source.url === "string") return { dangerous: nonRegistryDep(name, source.url, "direct URL install") };
    const folder = folderOf({ source }) ?? source.path;
    return { dangerous: nonRegistryDep(name, String(folder ?? "unknown"), "local folder or file") };
  };

  const thirdPartyCount = entries.length - members.length;
  const collected = collectPackages(thirdParty, direct, sourceOf);
  // Swapped packages are reported even when only a group or extra that is left out needs them.
  const leftOut = entries.filter((entry) => !isMember(entry) && !links.has(entry));
  const swapped = leftOut.map((entry) => sourceOf(entry)?.dangerous).filter((dep) => dep?.isSwapped);
  return {
    ...withNotes(
      { ...collected, dangerousDeps: [...collected.dangerousDeps, ...swapped] },
      leftOutNote(thirdPartyCount - thirdParty.size),
    ),
    sources: entries.flatMap((entry) => sourceOf(entry) ?? []),
    coveredFolders: members.map(folderOf).filter((folder) => typeof folder === "string"),
  };
}

/** Reads the extras of a poetry.lock entry: normalised extra → the packages it adds. */
const poetryExtras = remember(
  (entry) =>
    new Map(
      entriesOf(entry.extras).map(([key, list]) => [
        normalizeExtra(key),
        // "tomli (>=2) ; python_version < '3.11'" or, in extras of extras, "name[other]"
        listOf(list).flatMap((text) => parseDependencyString(String(text)) ?? []),
      ]),
    ),
);

/**
 * Reads the packages a poetry.lock entry needs.
 * @param {object} entry
 * @param {string|null} extra - null for the package itself
 * @param {Map<string, object[]>} byName
 * @returns {Array<{ entry: object, extras: string[] }>}
 */
function poetryNeeds(entry, extra, byName) {
  if (extra !== null) {
    return (poetryExtras(entry).get(extra) ?? []).flatMap(({ name, extras = [] }) =>
      (byName.get(normalizePackageName(name)) ?? []).map((target) => ({ entry: target, extras })),
    );
  }
  return entriesOf(entry.dependencies).flatMap(([name, value]) =>
    (Array.isArray(value) ? value : [value])
      .map((option) => (isTable(option) ? option : {}))
      .filter((option) => option.optional !== true)
      .filter((option) => typeof option.markers !== "string" || markerCanApply(option.markers))
      .flatMap((option) =>
        (byName.get(normalizePackageName(name)) ?? []).map((target) => ({
          entry: target,
          extras: listOf(option.extras).map((e) => normalizeExtra(String(e))),
        })),
      ),
  );
}

/**
 * Tells whether a poetry.lock entry belongs to development only.
 * Poetry 2.1 writes `groups`, Poetry before 1.5 `category`; in between it is not recorded.
 * @param {object} entry
 * @returns {boolean|null} null when the file does not say
 */
function isPoetryDevEntry(entry) {
  if (Array.isArray(entry.groups)) return !entry.groups.includes("main");
  return typeof entry.category === "string" ? entry.category !== "main" : null;
}

/**
 * Reads a poetry.lock.
 * @param {string} content
 * @param {boolean} includeTests - true to include development groups
 * @param {string|null} manifest - content of the pyproject.toml next to it
 * @returns {{ deps: object[], dangerousDeps: object[], privatePkgs: object[], note: string|null }}
 */
function readPoetryLock(content, includeTests, manifest) {
  const { entries, byName } = indexPackages(parseToml(content));
  const needsOf = (entry, extra) => poetryNeeds(entry, extra, byName);
  const project = manifest === null ? null : readPyprojectToml(manifest, includeTests);
  const starts = (project?.declared ?? []).flatMap(({ name, extras = [] }) =>
    (byName.get(normalizePackageName(name)) ?? []).map((entry) => ({ entry, extras })),
  );

  const isDevKnown = entries.every((entry) => isPoetryDevEntry(entry) !== null);
  const isListed = (entry) =>
    entry.optional !== true && (includeTests || isPoetryDevEntry(entry) !== true);
  // Poetry's own marks are more reliable than following the links, so the walk only decides
  // when they are missing.
  const roots =
    project && !isDevKnown
      ? starts
      : [...starts, ...entries.filter(isListed).map((entry) => ({ entry, extras: [] }))];
  const links = walkLock(roots, needsOf);
  if (isDevKnown) for (const entry of [...links.keys()]) if (!isListed(entry)) links.delete(entry);

  /** Tells where an entry comes from, or null for PyPI. */
  const sourceOf = ({ name, source }) => {
    if (!isTable(source)) return null;
    const url = String(source.url ?? "unknown");
    if (source.type === "legacy" || source.type === "pypi" || !source.type) {
      return isPypiUrl(url) ? null : { privatePkg: { name, url: hideCredentials(url) } };
    }
    const reasons = { git: "git source", url: "direct URL install" };
    const revision = source.type === "git" && (source.resolved_reference ?? source.reference);
    const spec = revision ? `${url}@${revision}` : url;
    return { dangerous: nonRegistryDep(name, spec, reasons[source.type] ?? "local folder or file") };
  };

  const isDevUnknown = !isDevKnown && !project && !includeTests;
  const result = withNotes(
    collectPackages(links, project ? new Set(starts.map((s) => s.entry)) : null, sourceOf),
    isDevUnknown
      ? "This poetry.lock does not say which packages are only for development, so all are listed."
      : leftOutNote(entries.length - links.size),
  );
  return { ...result, sources: entries.flatMap((entry) => sourceOf(entry) ?? []) };
}

/**
 * Reads a Pipfile.lock. It has no links between packages.
 * @param {string} content
 * @param {boolean} includeTests - true to include development packages
 * @param {string|null} manifest - content of the Pipfile next to it
 * @returns {{ deps: object[], dangerousDeps: object[], privatePkgs: object[], note: string|null }}
 */
function readPipfileLock(content, includeTests, manifest) {
  const data = JSON.parse(content);
  const project = manifest === null ? null : readPipfile(manifest, includeTests);
  const directNames = project && new Set(project.declared.map((d) => normalizePackageName(d.name)));
  const indexUrls = readIndexUrls(data._meta?.sources);
  // Pipenv does not always record the index, and older versions searched all of them. An entry
  // without one may then come from a private index.
  const isPrivate = ([, url]) => indexSource(url).length > 0;
  const [defaultName = "pypi"] = [...indexUrls].find(isPrivate) ?? indexUrls.keys();

  const isEntry = ([, entry]) => isTable(entry);
  const wanted = entriesOf(data.default).filter(isEntry);
  const wantedNames = new Set(wanted.map(([name]) => name));
  // Besides "develop", Pipenv allows groups with names of one's own.
  const develop = Object.entries(data)
    .filter(([group]) => group !== "_meta" && group !== "default")
    .flatMap(([, table]) => entriesOf(table))
    .filter((item) => isEntry(item) && !wantedNames.has(item[0]));
  /** Tells where an entry comes from, or null for PyPI. */
  const sourceOf = ([name, entry]) =>
    readSource(name, { ...entry, index: entry.index ?? defaultName }, indexUrls);

  const deps = [];
  const dangerousDeps = [];
  const privatePkgs = [];
  for (const [name, entry] of includeTests ? [...wanted, ...develop] : wanted) {
    const source = sourceOf([name, entry]);
    if (source?.dangerous) dangerousDeps.push(source.dangerous);
    else if (source) privatePkgs.push(source.privatePkg);
    else if (typeof entry.version === "string") {
      const isDirect = directNames && { direct: directNames.has(normalizePackageName(name)) };
      deps.push({ name, version: entry.version.replace(/^=+\s*/, ""), ...isDirect });
    }
  }
  return {
    deps,
    dangerousDeps,
    privatePkgs,
    note: leftOutNote(includeTests ? 0 : develop.length),
    sources: [...wanted, ...develop].flatMap((item) => sourceOf(item) ?? []),
  };
}

/**
 * Reads a Python lock file.
 * @param {string} filename - "uv.lock", "poetry.lock" or "Pipfile.lock"
 * @param {string} content
 * @param {{ includeTests?: boolean, manifest?: string|null }} [options]
 *   `manifest` is the content of the file named in MANIFEST_OF_LOCK (ecosystems.js), if there is one
 * @returns {{ deps: object[], dangerousDeps: object[], privatePkgs: object[], note: string|null, sources: object[], coveredFolders?: string[] }}
 * @throws {Error} when the file is damaged
 */
export function readPythonLock(filename, content, options = {}) {
  const { includeTests = false, manifest = null } = options;
  if (filename === "uv.lock") return readUvLock(content, includeTests);
  if (filename === "poetry.lock") return readPoetryLock(content, includeTests, manifest);
  return readPipfileLock(content, includeTests, manifest);
}

/**
 * Reads any Python file except requirements.txt, whose includes need access to other files.
 * @param {string} filename - one of PYTHON_FILENAMES
 * @param {string} content
 * @param {{ includeTests?: boolean, manifest?: string|null }} [options] - see readPythonLock
 * @returns {{ deps: object[], dangerousDeps: object[], privatePkgs: object[], sources?: object[], note?: string|null }}
 * @throws {Error} when the file is damaged
 */
export function readPythonFile(filename, content, options = {}) {
  if (filename === "pyproject.toml") return readPyprojectToml(content, options.includeTests);
  if (filename === "Pipfile") return readPipfile(content, options.includeTests);
  if (filename === "manifest.json") return readManifestJson(content);
  if (filename === "setup.cfg") return readSetupCfg(content);
  return readPythonLock(filename, content, options);
}
