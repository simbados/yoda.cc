/**
 * crates.io dependency resolver.
 *
 * Operates in one of two modes determined by the shape of the input deps:
 *
 *   • LOCKFILE MODE (from Cargo.lock):
 *     Each input dep carries an exact `version`. The lockfile already
 *     enumerates the full transitive closure, so we only fetch crate metadata
 *     (release date, total release count, first-release date) for each one —
 *     no recursive crawl.
 *
 *   • MANIFEST MODE (from Cargo.toml or package search):
 *     Each input dep carries a Cargo `versionSpec`, and optionally `features` and
 *     `defaultFeatures`. crateGraph.js works out which crates that leads to, the way
 *     Cargo writes a Cargo.lock; this file loads the data it asks for. A crate's
 *     `dev` dependencies are skipped because they are not part of the consumer's
 *     build graph.
 *
 * Concurrency is bounded so a project with many transitive crates does not flood
 * crates.io.
 */

import { Semaphore } from "../util/semaphore.js";
import { packageId } from "../util/dependencyPaths.js";
import { normalizeCrateName } from "./parserCore.js";
import { createCrateRecord, findConflicts, sameRequirements, walkCrates } from "./crateGraph.js";
import {
  fetchCrateInfo,
  fetchCrateIndex,
  getReleaseDate,
  getFirstReleaseDate,
  getReleaseCount,
  getRecentDownloads,
} from "./cratesClient.js";

const CONCURRENCY = 8;

/** Walks allowed after everything is loaded, in case versions never settle. */
const MAX_SETTLING_WALKS = 20;

/** Waits shorter than this are not worth mentioning. */
const NOTICEABLE_WAIT_MS = 4000;

/**
 * Creates a callback that tells the user, once per scan, why nothing seems to happen.
 * @param {(msg: string) => void} [onProgress]
 * @returns {(waitMs: number) => void}
 */
function createWaitNotice(onProgress) {
  let isTold = false;
  return (waitMs) => {
    if (isTold || waitMs < NOTICEABLE_WAIT_MS) return;
    isTold = true;
    onProgress?.(
      "  [warn] crates.io is not answering, probably because of its rate limit. Trying again for up to two minutes.",
    );
  };
}

/**
 * Builds the result for a crate version that was found.
 * @param {{ crate: object, versions: Array<object> }} crateData - crates.io record
 * @param {string} version
 * @returns {object}
 */
function buildResult(crateData, version) {
  const { name } = crateData.crate;
  return {
    name,
    version,
    releaseDate: getReleaseDate(crateData.versions, version),
    firstReleaseDate: getFirstReleaseDate(crateData.versions),
    releaseCount: getReleaseCount(crateData.versions),
    // A crate-level figure for the last 90 days that comes with the crate record.
    downloadsLastMonth: getRecentDownloads(crateData.crate),
    link: `https://crates.io/crates/${name}/${version}`,
  };
}

/**
 * Builds the result for a crate that could not be resolved.
 * @param {string} name
 * @param {string} version - text shown instead of a version
 * @param {string} error
 * @returns {object}
 */
function buildErrorResult(name, version, error) {
  return {
    name,
    version,
    releaseDate: "unknown",
    firstReleaseDate: "unknown",
    releaseCount: 0,
    downloadsLastMonth: null,
    link: `https://crates.io/crates/${name}`,
    error,
  };
}

/**
 * Creates a function that loads crate records, each at most once and never rejecting.
 * @param {(waitMs: number) => void} onRetry
 * @returns {(name: string) => Promise<{ data?: object|null, error?: string }>}
 */
function createInfoLoader(onRetry) {
  const loading = new Map();
  const semaphore = new Semaphore(CONCURRENCY);

  const loadCrate = (name) => {
    const key = normalizeCrateName(name);
    if (!loading.has(key)) {
      loading.set(
        key,
        (async () => {
          await semaphore.acquire();
          try {
            return { data: await fetchCrateInfo(name, { onRetry }) };
          } catch (err) {
            return { error: err.message };
          } finally {
            semaphore.release();
          }
        })(),
      );
    }
    return loading.get(key);
  };
  return loadCrate;
}

/**
 * Lockfile mode: loads the metadata of crates whose versions are already known.
 * @param {Array<{ name: string, version: string }>} packages
 * @param {(msg: string) => void} [onProgress]
 * @returns {Promise<Map<string, object>>} keyed by `name@version`
 */
async function resolveFromLock(packages, onProgress) {
  const results = new Map();
  const loadCrate = createInfoLoader(createWaitNotice(onProgress));

  await Promise.all(
    packages.map(async ({ name, version }) => {
      const { data, error } = await loadCrate(name);
      const resultKey = `${normalizeCrateName(name)}@${version}`;
      if (data) {
        if (!results.has(resultKey)) onProgress?.(`  ${data.crate.name} ${version}`);
        results.set(resultKey, buildResult(data, version));
        return;
      }
      if (!error) onProgress?.(`  [warn] Crate not found on crates.io: ${name}`);
      const message = error ?? "Crate not found on crates.io";
      results.set(resultKey, buildErrorResult(name, version, message));
    }),
  );
  return results;
}

/**
 * Manifest mode: finds all crates that a set of requirements leads to.
 *
 * Loading and walking alternate: a walk names the crates it lacks, and the next walk
 * starts when all of them have been requested and at least one answer is in. Release
 * dates and downloads are loaded alongside; without them a crate is still listed.
 *
 * @param {Array<{ name: string, versionSpec?: string|null, features?: string[], defaultFeatures?: boolean }>} roots
 * @param {(msg: string) => void} [onProgress]
 * @returns {Promise<Map<string, object>>} the first version of a crate is keyed by its
 *   normalised name, further ones by `name@version`; `direct` marks direct dependencies
 *   and `dependencies` lists the package ids a crate needs
 */
async function resolveFromRequirements(roots, onProgress) {
  const onRetry = createWaitNotice(onProgress);
  const loadInfo = createInfoLoader(onRetry);
  const loadErrors = new Map();
  const crates = new Map();
  const running = new Map();

  /** Loads the index file of one crate. Never rejects. */
  const loadCrate = async (key, name) => {
    let index = null;
    try {
      index = await fetchCrateIndex(name, { onRetry });
    } catch (err) {
      loadErrors.set(key, err.message);
    }
    crates.set(key, index && createCrateRecord(index.name, index.releases));
    if (index) {
      onProgress?.(`  ${index.name}`);
      loadInfo(index.name);
    }
  };

  let requirements = new Map();
  let walk;
  let isSettled = false;
  for (let settlingWalks = 0; !isSettled && settlingWalks < MAX_SETTLING_WALKS; ) {
    walk = walkCrates(roots, crates, requirements);
    isSettled = walk.missingCrates.size === 0 && sameRequirements(walk.requirements, requirements);
    requirements = walk.requirements;
    if (walk.missingCrates.size === 0) {
      settlingWalks++;
      continue;
    }

    const wanted = [...walk.missingCrates].filter(([key]) => !running.has(key));
    for (const [key, name] of wanted) {
      while (running.size >= CONCURRENCY) await Promise.race(running.values());
      running.set(
        key,
        loadCrate(key, name).finally(() => running.delete(key)),
      );
    }
    if (running.size > 0) await Promise.race(running.values());
  }

  for (const { key, versions } of findConflicts(walk.nodes)) {
    const { name } = crates.get(key);
    onProgress?.(
      `  [warn] ${name} is needed in versions that contradict each other (${versions.join(", ")}). Cargo may refuse this or choose differently.`,
    );
  }

  for (const { key, version, unknownFeatures } of walk.nodes.values()) {
    if (unknownFeatures.size === 0) continue;
    onProgress?.(
      `  [warn] ${crates.get(key).name} ${version} does not have the requested features: ${[...unknownFeatures].join(", ")}. Crates they need may be missing.`,
    );
  }

  const results = new Map();
  const packageIds = new Map(); // id in the walk → package id of its result
  /** Stores a result under the crate name, or under `id` when the name is taken. */
  const addResult = (key, id, result) => {
    results.set(results.has(key) ? id : key, result);
    packageIds.set(id, packageId(result.name, result.version));
  };

  for (const [id, { key, version, direct, needs }] of walk.nodes) {
    const { name } = crates.get(key);
    const { data, error = "Crate not found on crates.io" } = await loadInfo(name);
    const result = data ? buildResult(data, version) : buildErrorResult(name, version, error);
    addResult(key, id, { ...result, direct, needs });
  }
  for (const [id, { key, name, requirement, kind, direct }] of walk.problems) {
    const isMissing = kind === "missing";
    const error = isMissing
      ? (loadErrors.get(key) ?? "Crate not found on crates.io")
      : `No version matching "${requirement}" found on crates.io`;
    onProgress?.(`  [warn] ${name}: ${error}`);
    const { data } = isMissing ? {} : await loadInfo(name);
    addResult(key, id, {
      ...buildErrorResult(name, isMissing ? requirement : "not found", error),
      ...(data && {
        firstReleaseDate: getFirstReleaseDate(data.versions),
        releaseCount: getReleaseCount(data.versions),
        downloadsLastMonth: getRecentDownloads(data.crate),
      }),
      direct,
      needs: [],
    });
  }
  return new Map(
    [...results].map(([key, { needs, ...result }]) => [
      key,
      { ...result, dependencies: [...needs].map((id) => packageIds.get(id)) },
    ]),
  );
}

/**
 * Resolves crate metadata and (in manifest mode) transitive dependencies.
 *
 * Input shape:
 *   - Lockfile mode:  `{ name, version }`
 *   - Manifest mode:  `{ name, versionSpec, features?, defaultFeatures? }`
 *
 * Returns a Map keyed by `${normalizedName}@${version}` in lockfile mode. In manifest
 * mode the first version of a crate is keyed by `${normalizedName}` and further
 * versions by `${normalizedName}@${version}`.
 *
 * Result entries mirror the shape used by every other ecosystem so the shared
 * formatter and report generator can render them uniformly.
 *
 * @param {Array<{ name: string, version?: string, versionSpec?: string|null, features?: string[], defaultFeatures?: boolean }>} directDeps
 * @param {{ onProgress?: (msg: string) => void }} [opts]
 * @returns {Promise<Map<string, {
 *   name: string, version: string,
 *   releaseDate: string, firstReleaseDate: string,
 *   releaseCount: number, downloadsLastMonth: number|null,
 *   link: string, direct?: boolean, dependencies?: string[], error?: string
 * }>>}
 */
export async function resolveDependencies(directDeps, opts = {}) {
  const { onProgress } = opts;
  const isLocked = (dep) => typeof dep.version === "string" && dep.version.length > 0;
  const [locked, declared] = await Promise.all([
    resolveFromLock(directDeps.filter(isLocked), onProgress),
    resolveFromRequirements(
      directDeps.filter((dep) => !isLocked(dep)),
      onProgress,
    ),
  ]);
  return new Map([...locked, ...declared]);
}
