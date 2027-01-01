/**
 * Central registry of npm lock file descriptors.
 *
 * A new lock file format needs a parser, a graph reader in lockGraph.js, an entry in
 * NPM_LOCK_FILES, its filename in NPM_LOCK_FILENAMES (ecosystems.js) and detection in
 * detectNpmFormat (pastedDepsParser.js).
 *
 * This module is intentionally free of Node.js imports so it can run in the
 * browser (web UI).
 */

import { hideCredentials } from "../util/credentials.js";
import { parsePackageJson } from "./parserCore.js";
import { findUndeclaredAliases } from "./aliasCheck.js";
import { findSwappedPackages, partitionNpmPackages } from "./registryFilter.js";
import { parseAllSections, parsePackageLock } from "./lockParser.js";
import {
  getPnpmNote,
  getPnpmWarning,
  parsePnpmLock,
  parsePnpmDangerousDeps,
} from "./pnpmLockParser.js";
import { parseBunLock, parseBunDangerousDeps } from "./bunLockParser.js";
import { parseYarnLock, getYarnMajorVersion } from "./yarnLockParser.js";
import {
  readBunLockGraph,
  readPackageLockGraph,
  readPnpmLockGraph,
  readYarnLockGraph,
} from "./lockGraph.js";

/**
 * Descriptors of all npm lock files. Which file wins when a project has several is
 * decided by the order of NPM_LOCK_FILENAMES (ecosystems.js).
 *
 * Each descriptor has:
 *   filename    {string}   - file name (e.g. 'package-lock.json')
 *   parse       {Function} - parse(content, includeTests) → Array<{name, version, resolved}>
 *   parseAll    {Function} - optional; parseAll(content) → like parse, with entries that parse leaves out
 *   getNote     {Function} - getNote(content) → string|null
 *                            Informational message shown after results (ⓘ icon).
 *   getWarning  {Function} - getWarning(content, includeTests) → string|null
 *                            Privacy/security concern that requires user confirmation
 *                            before resolution proceeds. Displayed as ⚠ on CLI (stderr)
 *                            and as a modal dialog in the web UI.
 *   getDangerousDeps {Function} - getDangerousDeps(content, includeTests) →
 *                                  Array<{ name, spec, reason }>
 *                                  Non-registry dependency entries surfaced in the
 *                                  "non-standard sources" block (file:/link:/git:/
 *                                  github:/tarball entries from a lock file).
 *   recordsAddresses {Function} - recordsAddresses(content) → boolean, false when the format leaves out where packages come from
 *   getGraph    {Function} - getGraph(content, includeTests) → dependency graph
 *                            (see util/dependencyPaths.js) used for dependency paths.
 */
export const NPM_LOCK_FILES = [
  {
    filename: "package-lock.json",
    recordsAddresses: () => true,
    getGraph: readPackageLockGraph,
    parse: parsePackageLock,
    parseAll: parseAllSections,
    getNote: () => null,
    getWarning: () => null,
    getDangerousDeps: () => [],
  },
  {
    filename: "pnpm-lock.yaml",
    recordsAddresses: () => false,
    getGraph: readPnpmLockGraph,
    parse: parsePnpmLock,
    getNote: getPnpmNote,
    getWarning: getPnpmWarning,
    getDangerousDeps: parsePnpmDangerousDeps,
  },
  {
    filename: "bun.lock",
    recordsAddresses: () => true,
    getGraph: readBunLockGraph,
    parse: parseBunLock,
    getNote: () => null,
    getWarning: () => null,
    getDangerousDeps: parseBunDangerousDeps,
  },
  {
    filename: "yarn.lock",
    recordsAddresses: (content) => getYarnMajorVersion(content) === 1,
    getGraph: readYarnLockGraph,
    parse: parseYarnLock,
    getNote: () =>
      "yarn.lock does not flag packages as dev-only — all installed packages are listed, including test and dev dependencies.",
    getWarning: (content) =>
      getYarnMajorVersion(content) === 2
        ? "Yarn Berry (v2+) does not store registry URLs in yarn.lock — private registry packages cannot be detected and will be looked up against the public npm registry. This may expose internal package names to npm's servers. Private registry support requires parsing .yarnrc.yml, which is not yet supported."
        : null,
    getDangerousDeps: () => [],
  },
];

/** Shown with the results of a package.json, which cannot tell private names from public ones. */
const MANIFEST_NOTE =
  "package.json does not say which registry a package comes from, so all packages with a version or range were looked up on the public npm registry.";

/**
 * Returns the question for a lock file that could say where packages come from, but does not.
 * npm writes such files with the setting "omit-lockfile-registry-resolved".
 * @param {string} filename
 * @returns {string}
 */
function noAddressWarning(filename) {
  return `This ${filename} does not say where its packages come from. If this project uses a private registry, depsview cannot tell its packages apart from public ones and will look them up on the public npm registry. This can reveal internal package names to npm. If the project only uses public packages, you can safely continue.`;
}

/** Removes passwords and tokens from a dependency that comes from elsewhere. */
const withoutCredentials = (dep) => ({ ...dep, spec: hideCredentials(String(dep.spec)) });

/**
 * Reads the content of an npm dependency file.
 * @param {string} filename - one of NPM_FILENAMES
 * @param {string} content
 * @param {boolean} includeTests
 * @returns {{
 *   deps: Array<{ name: string, version?: string, versionSpec?: string|null }>,
 *   source: string,
 *   note: string|null,
 *   warning: string|null,
 *   privateCount: number,
 *   privatePkgs: Array<{ name: string, url: string, reason?: string }>,
 *   dangerousDeps: Array<{ name: string, spec: string, reason: string, isSwapped?: true }>,
 *   graph?: object|null
 * }} `graph` only for lock files, see readLockGraph
 */
export function readNpmFile(filename, content, includeTests) {
  const lock = NPM_LOCK_FILES.find((entry) => entry.filename === filename);
  if (!lock) {
    const { deps, dangerousDeps } = parsePackageJson(content, includeTests);
    const nothingSkipped = { note: MANIFEST_NOTE, warning: null, privateCount: 0, privatePkgs: [] };
    return { deps, source: filename, ...nothingSkipped, dangerousDeps: dangerousDeps.map(withoutCredentials) };
  }
  const { publicPkgs, privateCount, privatePkgs, isGuess } = partitionNpmPackages(
    lock.parse(content, includeTests),
    { recordsAddresses: lock.recordsAddresses(content) },
  );
  // Also development packages that are not listed: they are installed all the same.
  const swapped = [
    ...findSwappedPackages(lock.parseAll?.(content) ?? lock.parse(content, true)),
    ...findUndeclaredAliases(filename, content),
  ];
  return {
    deps: publicPkgs,
    source: filename,
    note: lock.getNote(content),
    warning: lock.getWarning(content, includeTests) ?? (isGuess ? noAddressWarning(filename) : null),
    privateCount,
    privatePkgs: privatePkgs.map((pkg) => ({ ...pkg, url: hideCredentials(pkg.url) })),
    dangerousDeps: [...swapped, ...lock.getDangerousDeps(content, includeTests)].map(withoutCredentials),
    graph: readLockGraph(filename, content, includeTests),
  };
}

/**
 * Reads the dependency graph of a lock file. A file whose links cannot be read still
 * has a usable package list, so failures give null instead of an error.
 * @param {string} filename
 * @param {string} content
 * @param {boolean} includeTests
 * @returns {object|null}
 */
export function readLockGraph(filename, content, includeTests) {
  try {
    const entry = NPM_LOCK_FILES.find((e) => e.filename === filename);
    return entry ? entry.getGraph(content, includeTests) : null;
  } catch {
    return null;
  }
}
