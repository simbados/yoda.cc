/**
 * Reads the JSON-style pnpm-lock.yaml that pnpm writes from lock file version 13 on.
 *
 * Differences from the older YAML style:
 *   - A document is JSON with trailing commas. It may follow a YAML document, because
 *     pnpm keeps its own version pinned in a separate first document.
 *   - `projects` replaces `importers`. A dependency is written as its specifier alone
 *     when the installed version follows from it, else as { specifier, version }.
 *   - `packages` holds both the metadata and the links. What differs between several
 *     installed copies of one version is listed under `snapshots` in the entry.
 *
 * The format has no public specification yet. The rules here follow pnpm's own reader
 * (pnpm/crates/lockfile/src/next_format and implied_version.rs in pnpm/pnpm).
 *
 * Browser-safe: no Node.js imports.
 */

import { stripTrailingCommas } from "./bunLockParser.js";

/**
 * Returns the value when it is a plain object, else an empty object.
 * @param {*} value
 * @returns {object}
 */
function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/**
 * Separates the YAML documents of a pnpm-lock.yaml from its JSON-style documents.
 * @param {string} content
 * @returns {{ yaml: string, next: object[] }} `yaml` holds all YAML documents joined
 * @throws {Error} when a JSON-style document cannot be read, e.g. a partial copy
 */
export function splitPnpmLock(content) {
  // Some editors save an invisible byte order mark at the start of a file.
  const documents = content.replace(/^\uFEFF/, "").split(/^---(?=\s|$)/m)
    .map((text) => text.replace(/^(?:\s*#[^\n]*(?:\n|$))+/, ""));
  const isNext = (text) => text.trimStart().startsWith("{");
  return {
    yaml: documents.filter((text) => !isNext(text)).join("\n"),
    next: documents.filter(isNext).map((text) => {
      try {
        return asObject(JSON.parse(stripTrailingCommas(text)));
      } catch (err) {
        throw new Error(`pnpm-lock.yaml is incomplete or damaged (${err.message})`);
      }
    }),
  };
}

/**
 * Returns the major lock file version of a JSON-style document.
 * @param {object} doc
 * @returns {number} NaN when it is missing
 */
export function nextMajorVersion(doc) {
  return typeof doc.lockfileVersion === "string" ? parseInt(doc.lockfileVersion, 10) : NaN;
}

/**
 * Lists the packages of a document. Entries that are not objects are ignored.
 * @param {object} doc
 * @returns {Array<[string, object]>} pairs of package key and entry
 */
export function nextPackages(doc) {
  return Object.entries(asObject(doc.packages)).map(([key, entry]) => [key, asObject(entry)]);
}

/**
 * Returns the package name at the start of "name@version" or "@scope/name@version".
 * @param {string} target
 * @returns {string|null} null when there is no version
 */
function nameBeforeVersion(target) {
  const at = target.indexOf("@", 1);
  return at === -1 ? null : target.slice(0, at);
}

/**
 * Finds the local folders that pnpm installs as copies, by package name.
 * @param {object} doc
 * @returns {Map<string, string|null>} name → "file:path", null when a name has several
 */
function injectedFolders(doc) {
  const folders = new Map();
  for (const [key] of nextPackages(doc)) {
    const name = nameBeforeVersion(key);
    const version = name && key.slice(name.length + 1).split("(")[0];
    if (version?.startsWith("file:")) folders.set(name, folders.has(name) ? null : version);
  }
  return folders;
}

/**
 * Lists the direct dependencies of every project in a document.
 *
 * Examples of the returned reference:
 *   "react": "18.3.1"                                    → "18.3.1"
 *   "ri": "npm:react-is@18.3.1"                          → "react-is@18.3.1"
 *   "react": "catalog:"                                  → version from settings.catalogs
 *   "react": { "specifier": "^18", "version": "18.3.1" } → "18.3.1"
 *   "web": "workspace:*"                                 → null (part of the project)
 *
 * @param {object} doc
 * @returns {Array<{ name: string, reference: string|null, dev: boolean }>}
 */
export function nextDirectDependencies(doc) {
  const catalogs = new Map(
    Object.entries(asObject(asObject(doc.settings).catalogs)).map(([name, entries]) => [
      name,
      new Map(Object.entries(asObject(entries))),
    ]),
  );
  const projects = Object.values(asObject(doc.projects)).map(asObject);
  const linkedNames = new Set(projects.map((project) => project.name));
  const folders = injectedFolders(doc);

  /**
   * @param {string} name - name of the dependency in the project
   * @param {string} specifier
   * @returns {string|null}
   */
  const implied = (name, specifier) => {
    if (specifier.startsWith("workspace:")) {
      const target = specifier.slice("workspace:".length);
      const wanted = nameBeforeVersion(target) ?? name;
      const folder = linkedNames.has(wanted) ? null : folders.get(wanted);
      return folder ? `${wanted}@${folder}` : null;
    }
    if (specifier.startsWith("catalog:")) {
      const entry = catalogs.get(specifier.slice("catalog:".length) || "default")?.get(name);
      const wanted = typeof entry === "string" ? entry : entry?.specifier;
      if (typeof wanted !== "string") return null;
      if (typeof entry?.version !== "string") return wanted.replace(/^npm:/, "");
      if (!wanted.startsWith("npm:")) return entry.version;
      const target = wanted.slice("npm:".length);
      return `${nameBeforeVersion(target) ?? target}@${entry.version}`;
    }
    return specifier.replace(/^npm:/, "");
  };

  const groups = [
    ["dependencies", false],
    ["optionalDependencies", false],
    ["packageManagerDependencies", false],
    ["configDependencies", false],
    ["devDependencies", true],
  ];
  return projects.flatMap((project) =>
    groups.flatMap(([group, dev]) =>
      Object.entries(asObject(project[group])).map(([name, value]) => {
        const specifier = typeof value === "string" ? value : value?.specifier;
        const version = value?.version;
        const reference =
          typeof version === "string"
            ? version
            : typeof specifier === "string"
              ? implied(name, specifier)
              : null;
        return { name, reference, dev };
      }),
    ),
  );
}

/**
 * Lists what a package needs, over all its installed copies. Peers count when pnpm
 * chose a version for them and the package asks for them itself (`below` marks peers
 * that only something further down asks for).
 * @param {object} entry - entry of `packages`
 * @returns {Array<[string, string]>} pairs of name and reference
 */
export function nextPackageReferences(entry) {
  const copies = [entry, ...(Array.isArray(entry.snapshots) ? entry.snapshots.map(asObject) : [])];
  return copies.flatMap((copy) => [
    ...["dependencies", "optionalDependencies"].flatMap((group) =>
      Object.entries(asObject(copy[group])).map(([name, value]) => [
        name,
        typeof value === "string" ? value : value?.version,
      ]),
    ),
    ...Object.entries(asObject(copy.peerDependencies))
      .filter(([, peer]) => !peer?.below)
      .map(([name, peer]) => [name, peer?.version]),
  ]).filter(([, reference]) => typeof reference === "string");
}
