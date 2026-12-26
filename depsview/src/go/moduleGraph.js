/**
 * Works out which listed Go modules need each other, for the dependency paths in the
 * web UI. The graph shape is described in util/dependencyPaths.js.
 *
 * Browser-safe: no Node.js imports.
 */

import { packageId } from "../util/dependencyPaths.js";

/** Rounds for modules that are only listed as indirect. Real projects need one or two. */
const MAX_FALLBACK_ROUNDS = 20;

const { compare } = new Intl.Collator("en", { numeric: true });

/**
 * Compares two Go versions. A pre-release comes before its release.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareVersions(a, b) {
  const [[coreA, preA], [coreB, preB]] = [a, b].map((version) => {
    const [text] = version.split("+");
    const dash = text.indexOf("-");
    return dash === -1 ? [text, null] : [text.slice(0, dash), text.slice(dash + 1)];
  });
  if (preA === null || preB === null) {
    return compare(coreA, coreB) || Number(preB !== null) - Number(preA !== null);
  }
  return compare(coreA, coreB) || compare(preA, preB);
}

/**
 * Links the listed modules through their go.mod files.
 *
 * A go.mod marks modules that it lists only for others as `// indirect`. Those entries
 * are left out, because they would link a module to everything below it. They are used
 * only for modules that cannot be reached otherwise.
 *
 * Go builds with one version per module. A requirement leads to the version the project
 * uses if that is known, otherwise to the lowest listed version that satisfies it.
 *
 * @param {Array<{ name: string, version: string, direct: boolean }>} modules - the listed modules
 * @param {Map<string, Array<{ name: string, version: string, indirect: boolean }>|null>} requirements
 *   package id → content of the module's go.mod, null when it could not be loaded
 * @param {object} [opts]
 * @param {boolean} [opts.knowsDirect=true] - whether `direct` is known for these modules
 * @param {Map<string, string>} [opts.selected] - module name → version the project uses
 * @returns {{ edges: Map<string, Set<string>>, direct: Set<string>|null, devDirect: Set<string> }}
 */
export function linkGoModules(modules, requirements, opts = {}) {
  const { knowsDirect = true, selected = new Map() } = opts;
  const ids = modules.map(({ name, version }) => packageId(name, version));
  const versionsOf = new Map();
  for (const { name, version } of modules) {
    if (!versionsOf.has(name)) versionsOf.set(name, []);
    versionsOf.get(name).push(version);
  }
  for (const versions of versionsOf.values()) versions.sort(compareVersions);
  const listed = new Set(ids);

  /** Finds the listed version that a requirement leads to. */
  const versionFor = ({ name, version }) => {
    const versions = versionsOf.get(name);
    if (versions.length === 1) return versions[0];
    if (listed.has(packageId(name, selected.get(name)))) return selected.get(name);
    if (listed.has(packageId(name, version))) return version;
    let low = 0;
    let high = versions.length - 1; // the highest one is used when none satisfies it
    while (low < high) {
      const middle = (low + high) >> 1;
      if (compareVersions(versions[middle], version) >= 0) high = middle;
      else low = middle + 1;
    }
    return versions[low];
  };

  const edges = new Map(ids.map((id) => [id, new Set()]));
  const listedBy = new Map(ids.map((id) => [id, []])); // as `// indirect`
  for (const { name, version } of modules) {
    const id = packageId(name, version);
    for (const requirement of requirements.get(id) ?? []) {
      if (requirement.name === name || !versionsOf.has(requirement.name)) continue;
      const target = packageId(requirement.name, versionFor(requirement));
      if (requirement.indirect) listedBy.get(target).push(id);
      else edges.get(id).add(target);
    }
  }

  const direct = new Set(
    modules.filter((m) => m.direct).map(({ name, version }) => packageId(name, version)),
  );
  const neededBy = (sources) => new Set(sources.flatMap((id) => [...edges.get(id)]));
  const needed = neededBy(ids);
  const isTop = (id) => !needed.has(id) && listedBy.get(id).length === 0;

  const reached = new Set();
  /** Marks a module and everything it needs as reached. */
  const reach = (start) => {
    const found = reached.has(start) ? [] : [start];
    reached.add(start);
    for (const id of found) {
      for (const next of edges.get(id)) {
        if (reached.has(next)) continue;
        reached.add(next);
        found.push(next);
      }
    }
  };
  for (const id of ids) if (knowsDirect ? direct.has(id) : isTop(id)) reach(id);

  /** Links a module from the go.mod files that list it as indirect, if one is reached. */
  const useIndirect = (id) => {
    if (reached.has(id) || !listedBy.get(id).some((source) => reached.has(source))) return;
    for (const source of listedBy.get(id)) edges.get(source).add(id);
    reach(id);
  };
  let left = ids.filter((id) => !reached.has(id));
  for (let round = 0, before = Infinity; left.length < before && round < MAX_FALLBACK_ROUNDS; round++) {
    before = left.length;
    // Modules that others lead to come last, so that their real path is used.
    const inner = neededBy(left);
    left.filter((id) => !inner.has(id)).forEach(useIndirect);
    left.forEach(useIndirect);
    left = left.filter((id) => !reached.has(id));
  }
  return { edges, direct: knowsDirect ? direct : null, devDirect: new Set() };
}
