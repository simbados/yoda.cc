/**
 * Go module dependency resolver.
 *
 * Two modes, chosen by the caller via `followTransitive`:
 *   - false (go.mod / go.sum input): the file already lists the modules to show,
 *     so only their metadata is fetched.
 *   - true (package search): each module's go.mod is fetched and its `require`
 *     directives are followed. A go.mod targeting Go 1.17+ lists every module
 *     needed to build it, so its requirements are recorded but not expanded.
 *     Expanding them would walk the go.mod of every historical version in the
 *     graph (many thousands of modules that Go itself never selects). Only
 *     older go.mod files, which omit indirect requirements, are followed deeper.
 *
 * Go always pins exact versions in go.mod, so no semver resolution is needed.
 *
 * When a path returns 404, the resolver walks up the path segments to find the
 * containing module root (e.g. "golang.org/x/lint/golint" → "golang.org/x/lint").
 * This mirrors what `go install` does and lets users enter tool package paths
 * directly.
 *
 * For each module we issue up to three requests:
 *   1. `/{module}/@v/{version}.info` → release date of the pinned version
 *   2. `/{module}/@v/list`           → total number of tagged releases
 *   3. `/{module}/@v/{version}.mod`  → go.mod for transitive dep discovery (followTransitive only)
 *
 * Concurrency is bounded by a semaphore so a project with many transitive deps
 * does not flood the proxy. A pending Map prevents duplicate lookups of the same
 * module@version, and an expanded Set prevents following a go.mod twice (cycle guard).
 */

import {
  fetchModuleInfo,
  fetchModuleVersionList,
  fetchModuleMod,
  getReleaseDate,
  isValidModulePath,
} from "./goClient.js";
import { parseGoMod, listsAllRequirements } from "./parserCore.js";
import { Semaphore } from "../util/semaphore.js";

const CONCURRENCY = 10;

/**
 * Resolves release metadata for a list of Go module dependencies, optionally
 * following the requires in each module's go.mod (see the file header).
 *
 * Each result entry mirrors the shape used by the npm/Python resolvers so the
 * shared formatter and report generator can render it uniformly. The Go proxy
 * does not expose download statistics, so `downloadsLastMonth` is null.
 *
 * @param {Array<{ name: string, version: string }>} directDeps - parsed module list
 * @param {{ onProgress?: (msg: string) => void, followTransitive?: boolean }} [opts]
 *   followTransitive defaults to true; pass false when directDeps came from a go.mod or go.sum
 * @returns {Promise<Map<string, { name: string, version: string, releaseDate: string, firstReleaseDate: string, releaseCount: number, downloadsLastMonth: number|null, link: string, error?: string }>>}
 */
export async function resolveDependencies(directDeps, opts = {}) {
  const { onProgress, followTransitive = true } = opts;
  const results = new Map();
  const pending = new Map();
  const expanded = new Set();
  const semaphore = new Semaphore(CONCURRENCY);

  /**
   * Tries the given path first; on 404 walks up path segments to find the
   * containing module root. Returns { moduleName, info } or null if not found
   * at any level. Minimum candidate length is 2 segments (e.g. "gopkg.in/pkg").
   */
  async function resolveModuleInfo(name, version) {
    const info = await fetchModuleInfo(name, version);
    if (info) return { moduleName: name, info };
    const segments = name.split("/");
    for (let i = segments.length - 1; i >= 2; i--) {
      const candidate = segments.slice(0, i).join("/");
      const parentInfo = await fetchModuleInfo(candidate, version);
      if (parentInfo) return { moduleName: candidate, info: parentInfo };
    }
    return null;
  }

  /**
   * Fetches and records the metadata row for one module@version. Memoised in
   * `pending`, so each module@version is looked up at most once.
   * Never throws: failures are recorded as an error row.
   * @param {string} name
   * @param {string} version - exact version, or the sentinel "latest"
   * @returns {Promise<{ moduleName: string, version: string }|null>} the
   *   canonical module root and concrete version, or null when unresolvable
   */
  function resolveMetadata(name, version) {
    const pendingKey = `${name.toLowerCase()}@${version}`;
    const existing = pending.get(pendingKey);
    if (existing) return existing;

    /** Records an error row for this module@version. */
    const recordError = (error) => {
      if (results.has(pendingKey)) return;
      results.set(pendingKey, {
        name,
        version,
        releaseDate: "unknown",
        firstReleaseDate: "unknown",
        releaseCount: 0,
        downloadsLastMonth: null,
        link: `https://pkg.go.dev/${name}@${version}`,
        error,
      });
    };

    const promise = (async () => {
      if (!isValidModulePath(name)) {
        onProgress?.(`  [warn] Invalid Go module path: ${name}`);
        recordError("Invalid Go module path");
        return null;
      }
      try {
        let resolution;
        let versions = [];
        await semaphore.acquire();
        try {
          resolution = await resolveModuleInfo(name, version);
          if (resolution) versions = await fetchModuleVersionList(resolution.moduleName);
        } finally {
          semaphore.release();
        }

        if (!resolution) {
          onProgress?.(`  [warn] Module not found on proxy.golang.org: ${name}@${version}`);
          recordError("Module not found on proxy.golang.org");
          return null;
        }

        const { moduleName, info } = resolution;
        const resolvedVersion = version === "latest" && info.Version ? info.Version : version;
        const key = `${moduleName.toLowerCase()}@${resolvedVersion}`;
        if (!results.has(key)) {
          onProgress?.(`  ${moduleName} ${resolvedVersion}`);
          results.set(key, {
            name: moduleName,
            version: resolvedVersion,
            releaseDate: getReleaseDate(info),
            firstReleaseDate: "unknown",
            releaseCount: versions.length,
            downloadsLastMonth: null,
            link: `https://pkg.go.dev/${moduleName}@${resolvedVersion}`,
          });
        }
        return { moduleName, version: resolvedVersion };
      } catch (err) {
        recordError(err.message);
        return null;
      }
    })();

    pending.set(pendingKey, promise);
    return promise;
  }

  /**
   * Resolves one module and, when `expand` is true, the modules its go.mod
   * requires. Expansion is tracked separately from the metadata lookup, so a
   * module first seen as a leaf can still be expanded when reached another way.
   * @param {string} name
   * @param {string} version
   * @param {boolean} expand - whether to follow this module's own requires
   * @returns {Promise<void>}
   */
  async function resolveOne(name, version, expand) {
    const resolved = await resolveMetadata(name, version);
    if (!resolved || !expand) return;

    const key = `${resolved.moduleName.toLowerCase()}@${resolved.version}`;
    if (expanded.has(key)) return;
    expanded.add(key);

    let modText;
    await semaphore.acquire();
    try {
      modText = await fetchModuleMod(resolved.moduleName, resolved.version);
    } catch {
      // An interrupted download must not fail the other modules.
      modText = null;
    } finally {
      semaphore.release();
    }
    if (!modText) return;

    // A Go 1.17+ go.mod already lists its full closure at the selected versions.
    const expandChildren = !listsAllRequirements(modText);
    await Promise.all(
      parseGoMod(modText).map((dep) => resolveOne(dep.name, dep.version, expandChildren)),
    );
  }

  await Promise.all(
    directDeps.map(({ name, version }) => resolveOne(name, version, followTransitive)),
  );
  return results;
}
