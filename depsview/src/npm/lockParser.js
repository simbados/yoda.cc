/**
 * package-lock.json parser.
 * Supports lockfileVersion 1, 2, and 3.
 * Returns a flat list of all installed packages with exact versions.
 * Packages with the same name but different versions are each included.
 * The same name@version appearing at multiple nested paths is listed once.
 * Packages flagged dev:true are excluded unless includeTests is true.
 */

import { resolveAlias } from "./parserCore.js";

/**
 * Extracts a package name from a node_modules path key used in v2/v3 lock files.
 * Keys look like "node_modules/lodash" or "node_modules/@scope/pkg".
 * For nested entries like "node_modules/a/node_modules/b" we take the final
 * package segment so every installed copy is represented.
 * Returns null for the root entry (empty string key).
 * @param {string} key
 * @returns {string|null}
 */
function nameFromKey(key) {
  if (!key) return null;
  const idx = key.lastIndexOf("node_modules/");
  if (idx === -1) return null;
  return key.slice(idx + "node_modules/".length);
}

/** Returns an address as written in the file, or null when there is none. */
const addressOf = (pkg) => (typeof pkg.resolved === "string" && pkg.resolved ? pkg.resolved : null);

/**
 * Finds the address of a v2/v3 entry. A bundled package has none of its own, because it
 * arrives inside another package, whose address then counts.
 * @param {object} packages - all entries by location
 * @param {string} key - e.g. "node_modules/npm/node_modules/abbrev"
 * @returns {string|null}
 */
function findAddress(packages, key) {
  let location = key;
  while (packages[location]?.inBundle === true && !addressOf(packages[location])) {
    const end = location.lastIndexOf("/node_modules/");
    if (end === -1) return null;
    location = location.slice(0, end);
  }
  return packages[location] ? addressOf(packages[location]) : null;
}

/**
 * Parses a v2/v3 package-lock.json using the `packages` object.
 * Deduplicates by name@version so the same package at multiple nested paths
 * is listed once per distinct version — different versions are each included.
 * @param {object} data - parsed JSON
 * @param {boolean} includeTests
 * @returns {Array<{ name: string, version: string }>}
 */
function parseV2(data, includeTests) {
  const packages = data.packages ?? {};
  const seen = new Set(); // name@version keys already added
  const results = [];

  for (const [key, pkg] of Object.entries(packages)) {
    if (!key) continue;
    if (!includeTests && pkg.dev === true) continue;
    const installedAs = nameFromKey(key);
    if (!installedAs || !pkg.version) continue;
    // npm records the real name only when it differs from the folder (an alias).
    const name = typeof pkg.name === "string" && pkg.name ? pkg.name : installedAs;
    const resolved = findAddress(packages, key);
    // The same version can come from two places, of which only one is public.
    const isBundled = resolved !== null && !addressOf(pkg);
    const dedupeKey = `${name}@${pkg.version} ${resolved} ${isBundled}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      results.push({ name, version: pkg.version, resolved, ...(isBundled && { isBundled }) });
    }
  }

  return results;
}

/**
 * Collects the packages of a v1 `dependencies` section with all nested copies. Uses a list
 * instead of recursion, so deeply nested files are no problem. Entries that are not
 * packages are skipped.
 * @param {object} dependencies
 * @param {boolean} includeTests
 * @returns {Array<{ name: string, version: string, resolved: string|null, isBundled?: boolean }>}
 */
function collectV1(dependencies, includeTests) {
  const results = new Map();
  const open = [{ entries: Object.entries(dependencies), at: 0, parentAddress: null }];
  while (open.length > 0) {
    const level = open.at(-1);
    if (level.at === level.entries.length) {
      open.pop();
      continue;
    }
    const [installedAs, pkg] = level.entries[level.at++];
    if (!pkg || typeof pkg !== "object" || (!includeTests && pkg.dev === true)) continue;
    const resolved = addressOf(pkg) ?? (pkg.bundled === true ? level.parentAddress : null);
    if (pkg.version && typeof pkg.version === "string") {
      // An alias is recorded as version "npm:real-name@1.2.3".
      const { name, versionSpec: version } = resolveAlias(installedAs, pkg.version);
      const isBundled = resolved !== null && !addressOf(pkg);
      const key = `${name}@${version} ${resolved} ${isBundled}`;
      if (!results.has(key)) results.set(key, { name, version, resolved, ...(isBundled && { isBundled }) });
    }
    if (pkg.dependencies && typeof pkg.dependencies === "object") {
      open.push({ entries: Object.entries(pkg.dependencies), at: 0, parentAddress: resolved });
    }
  }
  return [...results.values()];
}

/**
 * Parses a v1 package-lock.json using the `dependencies` object.
 * @param {object} data - parsed JSON
 * @param {boolean} includeTests
 * @returns {Array<{ name: string, version: string }>}
 */
function parseV1(data, includeTests) {
  return collectV1(data.dependencies ?? {}, includeTests);
}

/**
 * Tells which section of a package-lock.json counts. npm reads "packages" when it is there,
 * whatever the version of the file says.
 * @param {object} data - parsed JSON
 * @returns {boolean} true for "packages", false for the "dependencies" of old files
 */
function usesPackages(data) {
  return Object.keys(data.packages ?? {}).length > 0 || !data.dependencies;
}

/**
 * Parses a package-lock.json file into a flat list of installed packages.
 * Supports lockfileVersion 1, 2, and 3.
 * Packages with dev:true are excluded unless includeTests is true.
 * @param {string} content - raw file content
 * @param {boolean} includeTests - when true, dev packages are included
 * @returns {Array<{ name: string, version: string, resolved: string|null }>} `version` is an
 *   address for packages from Git or a folder in lockfileVersion 1
 */
function parsePackageLock(content, includeTests = false) {
  const data = JSON.parse(content);
  return usesPackages(data)
    ? parseV2(data, includeTests)
    : parseV1(data, includeTests);
}

/**
 * Lists the packages of both sections. Files of version 2 have "dependencies" for old
 * versions of npm, next to "packages". Either one can point to a wrong package.
 * @param {string} content
 * @returns {Array<{ name: string, version: string, resolved: string|null, isBundled?: boolean }>}
 */
function parseAllSections(content) {
  const data = JSON.parse(content);
  return [...parseV2(data, true), ...parseV1(data, true)];
}

export { parsePackageLock, parseAllSections, usesPackages };
