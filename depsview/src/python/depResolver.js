/**
 * Recursive dependency resolver.
 * Starting from direct dependencies, fetches each package from PyPI, resolves the best
 * matching version, then enqueues that version's own dependencies (requires_dist).
 * Cycle detection is handled by a `pending` Map that marks packages as in-flight
 * before any awaiting begins, so circular deps are skipped automatically.
 * A Semaphore limits concurrent HTTP requests to avoid overwhelming PyPI.
 */

import {
  fetchPackageInfo,
  fetchVersionInfo,
  getVersionList,
  getReleaseDate,
  getReleaseCount,
  getFirstReleaseDate,
  normalizePackageName,
} from "./pypiClient.js";
import { fetchDownloadStats } from "./pypiStatsClient.js";
import { resolveVersion } from "./versionResolver.js";
import { parseRequiresDist } from "./parserCore.js";
import { packageId } from "../util/dependencyPaths.js";
import { Semaphore } from "../util/semaphore.js";

const CONCURRENCY = 5;

/**
 * Resolves the complete transitive dependency graph of a Python project.
 *
 * Algorithm:
 *   - For each dep, create a Promise and record it in `pending` *before* awaiting,
 *     so any later encounter of the same package returns the existing Promise
 *     rather than starting a new fetch (handles cycles and diamonds).
 *   - The semaphore is acquired only for the HTTP fetch phase and released before
 *     recursing, preventing deadlock when children also need the semaphore.
 *   - The returned Map uses normalized package names as keys so lookups are
 *     case-insensitive and hyphen/underscore/dot-tolerant.
 *
 * @param {Array<{ name: string, versionSpec: string|null }>} directDeps - parsed direct deps
 * @param {{ onProgress?: (msg: string) => void, downloadStats?: boolean }} [opts]
 * @param {boolean} [opts.downloadStats=false] - when true, fetches monthly download counts
 *   from pypistats.org after the main resolution pass. Defaults to false to avoid
 *   rate-limit errors when many packages are resolved.
 * @returns {Promise<Map<string, { name: string, version: string, releaseDate: string, releaseCount: number, downloadsLastMonth: number|null, direct: boolean, dependencies: string[], error?: string }>>}
 *   `dependencies` holds package ids, see util/dependencyPaths.js
 */
async function resolveDependencies(directDeps, opts = {}) {
  const { onProgress, downloadStats = false } = opts;

  /** @type {Map<string, object>} normalized name → resolved result */
  const results = new Map();

  /** @type {Map<string, Promise<void>>} normalized name → in-flight promise (cycle guard) */
  const pending = new Map();

  /** @type {Map<string, string[]>} normalized name → normalized names it needs */
  const needs = new Map();

  const semaphore = new Semaphore(CONCURRENCY);

  /**
   * Resolves a single package and recursively enqueues its dependencies.
   * Returns the shared Promise so callers can await the same work without duplicating it.
   * @param {{ name: string, versionSpec: string|null }} dep
   * @returns {Promise<void>}
   */
  function fetchOne(dep) {
    const key = normalizePackageName(dep.name);
    if (pending.has(key)) return pending.get(key);

    const promise = (async () => {
      await semaphore.acquire();

      let packageData;
      try {
        packageData = await fetchPackageInfo(dep.name);
      } finally {
        semaphore.release();
      }

      if (!packageData) {
        onProgress?.(`  [warn] Package not found on PyPI: ${dep.name}`);
        results.set(key, {
          name: dep.name,
          version: "not found",
          releaseDate: "unknown",
          firstReleaseDate: "unknown",
          releaseCount: 0,
          link: `https://pypi.org/project/${dep.name}/`,
          error: "Package not found on PyPI",
        });
        return;
      }

      const allVersions = getVersionList(packageData);
      const { version } = resolveVersion(dep.versionSpec, allVersions);

      if (version === null) {
        const specLabel = dep.versionSpec ?? "(unknown spec)";
        onProgress?.(`  [warn] No version matching "${specLabel}" found for ${dep.name}`);
        results.set(key, {
          name: dep.name,
          version: "not found",
          releaseDate: "unknown",
          firstReleaseDate: "unknown",
          releaseCount: getReleaseCount(packageData),
          link: `https://pypi.org/project/${dep.name}/`,
          error: `No version matching "${specLabel}" found on PyPI`,
        });
        return;
      }

      onProgress?.(`  ${packageData.info.name} ${version}`);

      // Use the specific version's requires_dist if it differs from the latest
      let requiresDist = packageData.info.requires_dist ?? [];
      if (version && version !== packageData.info.version) {
        await semaphore.acquire();
        let versionData;
        try {
          versionData = await fetchVersionInfo(dep.name, version);
        } finally {
          semaphore.release();
        }
        if (versionData?.info?.requires_dist) {
          requiresDist = versionData.info.requires_dist;
        }
      }

      const releaseDate = getReleaseDate(packageData, version);
      const firstReleaseDate = getFirstReleaseDate(packageData);
      const releaseCount = getReleaseCount(packageData);
      const resolvedName = packageData.info.name;
      results.set(key, {
        name: resolvedName,
        version,
        releaseDate,
        firstReleaseDate,
        releaseCount,
        link: `https://pypi.org/project/${resolvedName}/`,
      });

      // Parse and enqueue transitive dependencies (skip already-pending ones)
      const requirements = requiresDist.map((d) => parseRequiresDist(d)).filter(Boolean);
      needs.set(
        key,
        requirements.map((d) => normalizePackageName(d.name)),
      );
      const transitiveDeps = requirements.filter(
        (d) => !pending.has(normalizePackageName(d.name)),
      );

      await Promise.all(transitiveDeps.map((d) => fetchOne(d)));
    })().catch((err) => {
      results.set(key, {
        name: dep.name,
        version: "error",
        releaseDate: "unknown",
        firstReleaseDate: "unknown",
        releaseCount: 0,
        link: `https://pypi.org/project/${dep.name}/`,
        error: err.message,
      });
    });

    pending.set(key, promise);
    return promise;
  }

  await Promise.all(directDeps.map((d) => fetchOne(d)));

  // ── Post-resolution pass: fetch download stats from pypistats.org ──────────
  // Only runs when the caller opts in via downloadStats: true.
  // Runs after the BFS so all packages are known upfront and every stats request
  // can fire in parallel without competing with the critical-path resolution work.
  if (downloadStats) {
    onProgress?.("\nFetching download statistics...");
    const statsSemaphore = new Semaphore(CONCURRENCY);

    await Promise.all(
      [...results.values()].map(async (result) => {
        await statsSemaphore.acquire();
        let stats;
        try {
          stats = await fetchDownloadStats(result.name);
        } finally {
          statsSemaphore.release();
        }
        result.downloadsLastMonth = stats?.lastMonth ?? null;
      }),
    );
  } else {
    // Explicitly mark every result so downstream formatters see null rather than undefined.
    for (const result of results.values()) {
      result.downloadsLastMonth = null;
    }
  }

  const directKeys = new Set(directDeps.map((d) => normalizePackageName(d.name)));
  const idOf = ({ name, version }) => packageId(name, version);
  return new Map(
    [...results].map(([key, result]) => [
      key,
      {
        ...result,
        direct: directKeys.has(key),
        dependencies: [...new Set(needs.get(key))].map((needed) => idOf(results.get(needed))),
      },
    ]),
  );
}

export { resolveDependencies };
