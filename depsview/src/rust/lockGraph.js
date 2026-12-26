/**
 * Reads the links between crates from a parsed Cargo.lock, for the dependency paths in
 * the web UI. The graph shape is described in util/dependencyPaths.js.
 *
 * Browser-safe: no Node.js imports.
 */

import { packageId } from "../util/dependencyPaths.js";

/**
 * Builds the dependency graph of a Cargo.lock.
 *
 * Crates without a source belong to the project: its workspace members and local
 * folders. They are left out, and what they need counts as direct. Cargo.lock does not
 * tell development dependencies apart, so those count as direct too.
 *
 * @param {Array<{ name: string, version: string, source: string|null, dependencies: string[] }>} packages
 *   from parseCargoLock
 * @returns {{ edges: Map<string, Set<string>>, direct: Set<string>|null, devDirect: Set<string> }}
 *   `direct` is null when the file does not contain the project itself
 */
export function cargoLockGraph(packages) {
  // The ways a reference can be written. One without a source means the local crate when
  // a version exists both locally and elsewhere. References leave out the commit that
  // ends a git source. "name version (" finds any published copy, for unknown sources.
  const byReference = new Map();
  const localFirst = [...packages].sort((a, b) => Boolean(a.source) - Boolean(b.source));
  for (const pkg of localFirst) {
    const { name, version, source } = pkg;
    const exact = `${name} ${version}`;
    const withSource = source ? [`${exact} (${source.split("#")[0]})`, `${exact} (`] : [];
    for (const reference of [name, exact, ...withSource]) {
      if (!byReference.has(reference)) byReference.set(reference, pkg);
    }
  }

  /**
   * Finds the crates that a crate needs, without local ones.
   * @param {{ dependencies: string[] }} pkg
   * @returns {string[]} package ids
   */
  const neededBy = (pkg) =>
    pkg.dependencies.flatMap((reference) => {
      const sourceStart = reference.indexOf(" (");
      const found =
        byReference.get(reference) ??
        (sourceStart === -1 ? undefined : byReference.get(reference.slice(0, sourceStart + 2)));
      return found?.source ? [packageId(found.name, found.version)] : [];
    });

  const edges = new Map();
  for (const pkg of packages.filter((p) => p.source)) {
    const id = packageId(pkg.name, pkg.version);
    if (!edges.has(id)) edges.set(id, new Set());
    for (const needed of neededBy(pkg)) edges.get(id).add(needed);
  }
  const local = packages.filter((p) => !p.source);
  return {
    edges,
    direct: local.length > 0 ? new Set(local.flatMap(neededBy)) : null,
    devDirect: new Set(),
  };
}
