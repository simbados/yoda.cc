/**
 * crates.io dependency resolver.
 *
 * Operates in one of two modes determined by the shape of the input deps:
 *
 *   • LOCKFILE MODE (from Cargo.lock):
 *     Each input dep carries an exact `version`. The lockfile already
 *     enumerates the full transitive closure, so we only fetch the index file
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
  fetchCrateIndex,
  fetchRecentDownloads,
  getReleaseDate,
  getFirstReleaseDate,
  getReleaseCount,
} from "./cratesClient.js";
import { createBatchLoader } from "../util/batchLoader.js";

const CONCURRENCY = 48;

/** Crates per request for download counts. The API allows 100, but smaller ones are faster. */
const DOWNLOADS_BATCH = 50;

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
 * @param {{ name: string, dates: Record<string, string|null> }} index - see fetchCrateIndex
 * @param {string} version
 * @param {number|null} downloads - of the last 90 days, all versions together
 * @returns {object}
 */
function buildResult({ name, dates }, version, downloads) {
  return {
    name,
    version,
    releaseDate: getReleaseDate(dates, version),
    firstReleaseDate: getFirstReleaseDate(dates),
    releaseCount: getReleaseCount(dates),
    downloadsLastMonth: downloads,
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
 * Creates a loader for download counts. A count that cannot be loaded is null, and the
 * user is told once.
 * @param {(msg: string) => void} [onProgress]
 * @returns {{ load: (name: string) => Promise<number|null>, flush: () => void }}
 */
function createDownloadsLoader(onProgress) {
  let isTold = false;
  const onFailure = (err) => {
    if (!isTold) onProgress?.(`  [warn] Some download counts could not be loaded: ${err.message}`);
    isTold = true;
  };
  return createBatchLoader((names) => fetchRecentDownloads(names, { onFailure }), {
    batchSize: DOWNLOADS_BATCH,
    collectMs: 20,
  });
}

/**
 * Lockfile mode: loads the metadata of crates whose versions are already known.
 * @param {Array<{ name: string, version: string }>} packages
 * @param {(msg: string) => void} [onProgress]
 * @returns {Promise<Map<string, object>>} keyed by `name@version`
 */
async function resolveFromLock(packages, onProgress) {
  const onRetry = createWaitNotice(onProgress);
  const downloads = createDownloadsLoader(onProgress);
  const semaphore = new Semaphore(CONCURRENCY);
  const loading = new Map();

  /** Loads the index file of a crate once, although it can be locked in several versions. */
  const loadIndex = (name) => {
    const key = normalizeCrateName(name);
    if (!loading.has(key)) {
      const load = async () => {
        await semaphore.acquire();
        try {
          const index = await fetchCrateIndex(name, { onRetry });
          if (index) downloads.load(index.name);
          return { index };
        } catch (err) {
          return { error: err.message };
        } finally {
          semaphore.release();
        }
      };
      loading.set(key, load());
    }
    return loading.get(key);
  };

  const loaded = await Promise.all(
    packages.map(async ({ name, version }) => {
      const { index, error } = await loadIndex(name);
      if (index) onProgress?.(`  ${index.name} ${version}`);
      else if (!error) onProgress?.(`  [warn] Crate not found on crates.io: ${name}`);
      return { name, version, index, error };
    }),
  );
  downloads.flush();
  return new Map(
    await Promise.all(
      loaded.map(async ({ name, version, index, error = "Crate not found on crates.io" }) => [
        `${normalizeCrateName(name)}@${version}`,
        index
          ? buildResult(index, version, await downloads.load(index.name))
          : buildErrorResult(name, version, error),
      ]),
    ),
  );
}

/**
 * Manifest mode: finds all crates that a set of requirements leads to.
 *
 * Loading and walking alternate: a walk names the crates it lacks, and the next walk
 * starts when all of them have been requested and at least one answer is in. Download
 * counts are loaded alongside; without them a crate is still listed.
 *
 * @param {Array<{ name: string, versionSpec?: string|null, features?: string[], defaultFeatures?: boolean }>} roots
 * @param {(msg: string) => void} [onProgress]
 * @returns {Promise<Map<string, object>>} the first version of a crate is keyed by its
 *   normalised name, further ones by `name@version`; `direct` marks direct dependencies
 *   and `dependencies` lists the package ids a crate needs
 */
async function resolveFromRequirements(roots, onProgress) {
  const onRetry = createWaitNotice(onProgress);
  const downloads = createDownloadsLoader(onProgress);
  const indexes = new Map();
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
      indexes.set(key, index);
      downloads.load(index.name);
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

  downloads.flush();
  const results = new Map();
  const packageIds = new Map(); // id in the walk → package id of its result
  /** Stores a result under the crate name, or under `id` when the name is taken. */
  const addResult = (key, id, result) => {
    results.set(results.has(key) ? id : key, result);
    packageIds.set(id, packageId(result.name, result.version));
  };

  for (const [id, { key, version, direct, needs }] of walk.nodes) {
    const index = indexes.get(key);
    const result = buildResult(index, version, await downloads.load(index.name));
    addResult(key, id, { ...result, direct, needs });
  }
  for (const [id, { key, name, requirement, kind, direct }] of walk.problems) {
    const isMissing = kind === "missing";
    const error = isMissing
      ? (loadErrors.get(key) ?? "Crate not found on crates.io")
      : `No version matching "${requirement}" found on crates.io`;
    onProgress?.(`  [warn] ${name}: ${error}`);
    const index = isMissing ? null : indexes.get(key);
    addResult(key, id, {
      ...buildErrorResult(name, isMissing ? requirement : "not found", error),
      ...(index && {
        firstReleaseDate: getFirstReleaseDate(index.dates),
        releaseCount: getReleaseCount(index.dates),
        downloadsLastMonth: await downloads.load(index.name),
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
