/**
 * Answers "why is this package here?" for any ecosystem.
 *
 * A dependency graph has this shape:
 *   edges     {Map<string, Set<string>>} package id → ids of the packages it needs
 *   direct    {Set<string>|null}         direct dependencies, null when the source does not say
 *   devDirect {Set<string>}              development dependencies that are not listed themselves
 *
 * Browser-safe: no Node.js imports.
 */

/**
 * Builds the id that identifies one version of a package in a dependency graph.
 * Example: packageId("qs", "6.14.0") → "qs@6.14.0"
 * @param {string} name
 * @param {string} version
 * @returns {string}
 */
export function packageId(name, version) {
  return `${name}@${version}`;
}

/**
 * Builds a dependency graph from resolver results that carry `direct` and `dependencies`.
 * @param {Map<string, { name: string, version: string, direct?: boolean, dependencies?: string[] }>} results
 * @returns {{ edges: Map<string, Set<string>>, direct: Set<string>, devDirect: Set<string> }}
 */
export function graphFromResults(results) {
  const rows = [...results.values()].map((r) => ({ ...r, id: packageId(r.name, r.version) }));
  return {
    edges: new Map(rows.map((r) => [r.id, new Set(r.dependencies ?? [])])),
    direct: new Set(rows.filter((r) => r.direct).map((r) => r.id)),
    devDirect: new Set(),
  };
}

/**
 * Reverses a graph: package id → ids of the packages that need it.
 * @param {Map<string, Set<string>>} edges
 * @returns {Map<string, string[]>}
 */
function reverseEdges(edges) {
  const reversed = new Map();
  for (const [from, targets] of edges) {
    for (const to of targets) {
      if (!reversed.has(to)) reversed.set(to, []);
      if (to !== from) reversed.get(to).push(from);
    }
  }
  return reversed;
}

/**
 * Lists every package that can be reached from the given ones, including themselves.
 * @param {Map<string, Set<string>>} edges
 * @param {Iterable<string>} starts
 * @returns {Set<string>}
 */
function reachableFrom(edges, starts) {
  const seen = new Set(starts);
  // A Set also visits the items added while it is being iterated.
  for (const id of seen) for (const next of edges.get(id) ?? []) seen.add(next);
  return seen;
}

/**
 * Prepares a graph for path lookups. Each lookup visits every link at most once, so
 * it stays fast for thousands of packages.
 *
 * `find(id)` returns null when nothing is known about the package, otherwise:
 *   kind       'direct'  paths start at direct dependencies
 *              'dev'     only development dependencies lead here
 *              'top'     direct dependencies are unknown, so paths start at packages
 *                        that nothing else needs
 *   starts     {string[]} where paths start, shortest path first. Empty for 'top' when
 *              packages only need each other
 *   pathFrom   {(start: string) => string[]} shortest path from a start to the package
 *   dependents {string[]} packages that need this one, sorted by name
 *
 * @param {{ edges: Map<string, Set<string>>, direct: Set<string>|null, devDirect: Set<string> }} graph
 * @returns {{ find: (id: string) => object|null }}
 */
export function createPathFinder({ edges, direct, devDirect }) {
  const neededBy = reverseEdges(edges);
  const topLevel = new Set([...edges.keys()].filter((id) => !neededBy.get(id)?.length));
  const groups = [
    direct
      ? { kind: "direct", roots: direct, reachable: reachableFrom(edges, direct) }
      : { kind: "top", roots: topLevel, reachable: reachableFrom(edges, edges.keys()) },
    { kind: "dev", roots: devDirect, reachable: reachableFrom(edges, devDirect) },
  ];

  return {
    find(id) {
      const group = groups.find(({ reachable }) => reachable.has(id));
      if (!group) return null;
      const dependentsOf = (key) =>
        (neededBy.get(key) ?? []).filter((dependent) => group.reachable.has(dependent));

      // Walk backwards from the package. `towards` maps each package found to the
      // next step on its shortest path; insertion order is by distance.
      const towards = new Map([[id, null]]);
      for (const key of towards.keys()) {
        for (const dependent of dependentsOf(key)) {
          if (!towards.has(dependent)) towards.set(dependent, key);
        }
      }

      return {
        kind: group.kind,
        starts: [...towards.keys()].filter((key) => group.roots.has(key)),
        pathFrom(start) {
          const path = [];
          for (let key = start; key != null; key = towards.get(key)) path.push(key);
          return path;
        },
        dependents: dependentsOf(id).sort((a, b) => a.localeCompare(b)),
      };
    },
  };
}
