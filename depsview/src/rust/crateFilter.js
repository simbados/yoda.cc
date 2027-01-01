/**
 * Utilities for filtering Cargo packages by whether they are publicly
 * resolvable via the crates.io JSON API.
 *
 * A `[[package]]` entry in `Cargo.lock` is considered **public** when its
 * `source` field starts with one of the two crates.io URLs:
 *
 *   registry+https://github.com/rust-lang/crates.io-index    (legacy git index)
 *   sparse+https://index.crates.io/                           (since Cargo 1.70)
 *
 * Anything else is private or non-standard:
 *   - `git+…`         — git dependency (not on a registry)
 *   - `registry+…`    — alternative registry (corporate / internal)
 *   - `sparse+…`      — non-crates.io sparse index
 *   - `path+…`        — local path replacement
 *   - source omitted  — workspace member or the project itself; not resolvable
 */

import { hideCredentials } from "../util/credentials.js";
import { cargoLockGraph } from "./lockGraph.js";
import { isCratesIoSource, parseCargoLock, parseCargoToml } from "./parserCore.js";

/**
 * Splits crates into those from crates.io and private ones. Crates without a source are
 * the project itself or its workspace members, and are left out.
 * @param {Array<{ name: string, version: string, source: string|null }>} packages
 * @returns {{
 *   publicPkgs:   Array<{ name: string, version: string, source: string }>,
 *   privateCount: number,
 *   privatePkgs:  Array<{ name: string, url: string }>
 * }}
 */
export function partitionCargoPackages(packages) {
  const publicPkgs = [];
  const privatePkgs = [];

  for (const pkg of packages) {
    if (isCratesIoSource(pkg.source)) {
      publicPkgs.push(pkg);
    } else if (pkg.source) {
      privatePkgs.push({ name: pkg.name, url: hideCredentials(pkg.source) });
    }
  }

  return { publicPkgs, privateCount: privatePkgs.length, privatePkgs };
}

/**
 * Reads the content of a Cargo file.
 * @param {string} filename - "Cargo.lock" or "Cargo.toml"
 * @param {string} content
 * @param {boolean} [includeTests] - include `[dev-dependencies]` of a Cargo.toml
 * @returns {{
 *   deps: Array<{ name: string, version?: string, source?: string|null, versionSpec?: string|null, features?: string[], defaultFeatures?: false }>,
 *   source: string,
 *   privateCount: number,
 *   privatePkgs: Array<{ name: string, url: string }>,
 *   dangerousDeps: Array<{ name: string, spec: string, reason: string }>,
 *   graph?: object
 * }} `graph` (Cargo.lock only) is described in util/dependencyPaths.js
 */
export function readCargoFile(filename, content, includeTests = false) {
  if (filename === "Cargo.toml") {
    const { deps, dangerousDeps } = parseCargoToml(content, includeTests);
    return { deps, source: filename, privateCount: 0, privatePkgs: [], dangerousDeps };
  }
  const packages = parseCargoLock(content);
  const { publicPkgs, privateCount, privatePkgs } = partitionCargoPackages(packages);
  const graph = cargoLockGraph(packages);
  return { deps: publicPkgs, source: filename, privateCount, privatePkgs, dangerousDeps: [], graph };
}
