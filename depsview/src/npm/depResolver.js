/**
 * npm dependency resolver — two resolution paths in one interface.
 *
 * Lock file path  (input items have a `version` property):
 *   All packages are already resolved. Fetch registry metadata in parallel
 *   for release dates and counts; no recursive traversal needed.
 *
 * package.json path  (input items have a `versionSpec` property):
 *   Follow transitive dependencies the way npm does: choose one main version per
 *   package, reuse it wherever it fits, and add another version only where it does
 *   not. Packages are handled in npm's order, so the result does not depend on which
 *   response arrives first. Peer and optional dependencies are not followed.
 */

import {
  fetchPackageInfo,
  getVersionList,
  getDistTags,
  isDeprecated,
  getReleaseDate,
  getFirstReleaseDate,
  getReleaseCount,
} from "./npmClient.js";
import { fetchDownloadCounts } from "./npmStatsClient.js";
import { createBatchLoader } from "../util/batchLoader.js";
import { resolveVersion, canReuseVersion } from "./versionResolver.js";
import { isNonRegistrySpec, resolveAlias } from "./parserCore.js";
import { packageId } from "../util/dependencyPaths.js";
import { Semaphore } from "../util/semaphore.js";

const CONCURRENCY = 48;

/** Names per request for download counts; the API allows 128. */
const COUNTS_BATCH = 128;
const nameOrder = new Intl.Collator("en");

/**
 * Normalizes an npm package name for use as a Map key.
 * npm package names are lowercase by convention; we lowercase defensively.
 * @param {string} name
 * @returns {string}
 */
function normalizePackageName(name) {
  return name.toLowerCase();
}

/**
 * Builds the registry result object stored in the results Map.
 * @param {object} packageData - npm registry document
 * @param {string} fallbackName - name to use when packageData.name is absent
 * @param {string} version
 * @returns {object}
 */
function buildResult(packageData, fallbackName, version) {
  const name = packageData?.name ?? fallbackName;
  return {
    name,
    version,
    releaseDate: getReleaseDate(packageData, version),
    firstReleaseDate: getFirstReleaseDate(packageData),
    releaseCount: getReleaseCount(packageData),
    downloadsLastMonth: null,
    link: `https://www.npmjs.com/package/${name}`,
  };
}

/**
 * Lock file path: all packages are already known with exact versions.
 * Fires all registry metadata fetches in parallel (bounded by semaphore).
 * @param {Array<{ name: string, version: string }>} packages
 * @param {{ onProgress?: (msg: string) => void }} opts
 * @returns {Promise<Map<string, object>>}
 */
async function resolveFromLock(packages, opts) {
  const { onProgress } = opts;
  const results = new Map();
  const semaphore = new Semaphore(CONCURRENCY);

  await Promise.all(
    packages.map(async ({ name, version }) => {
      // Key includes version so multiple installed versions of the same package
      // each get their own entry in the results Map.
      const key = `${normalizePackageName(name)}@${version}`;
      try {
        await semaphore.acquire();
        let packageData;
        try {
          packageData = await fetchPackageInfo(name);
        } finally {
          semaphore.release();
        }

        if (!packageData) {
          onProgress?.(`  [warn] Package not found on npm registry: ${name}`);
          results.set(key, buildErrorResult(name, version, "Package not found on npm registry"));
          return;
        }

        onProgress?.(`  ${packageData.name ?? name} ${version}`);
        const result = buildResult(packageData, name, version);
        opts.loadCount?.(result.name);
        results.set(key, result);
      } catch (err) {
        // A network error on one package must not abort the entire batch —
        // store it as an error entry and continue resolving the rest.
        results.set(key, buildErrorResult(name, version, err.message));
      }
    }),
  );

  return results;
}

/**
 * Builds the result object for a package that could not be resolved.
 * @param {string} name
 * @param {string} version - text shown instead of a version
 * @param {string} error
 * @param {number} [releaseCount=0]
 * @returns {object}
 */
function buildErrorResult(name, version, error, releaseCount = 0) {
  return {
    name,
    version,
    releaseDate: "unknown",
    firstReleaseDate: "unknown",
    releaseCount,
    downloadsLastMonth: null,
    link: `https://www.npmjs.com/package/${name}`,
    error,
  };
}

/**
 * Lists the registry dependencies of one published version, sorted by name.
 * @param {object} packageData - npm registry document
 * @param {string} version
 * @returns {Array<{ name: string, versionSpec: string|null, installName: string }>}
 */
function dependenciesOf(packageData, version) {
  return Object.entries(packageData.versions?.[version]?.dependencies ?? {})
    .filter(([, spec]) => !isNonRegistrySpec(spec))
    .sort(([a], [b]) => nameOrder.compare(a, b))
    .map(([name, spec]) => ({ ...resolveAlias(name, spec), installName: name }));
}

/**
 * Orders packages the way npm expands them: main versions first, then by name.
 * @param {{ sortKey: string, isExtra: boolean }} a
 * @param {{ sortKey: string, isExtra: boolean }} b
 * @returns {number}
 */
function compareExpansion(a, b) {
  if (a.isExtra !== b.isExtra) return a.isExtra ? 1 : -1;
  return nameOrder.compare(a.sortKey, b.sortKey);
}

/**
 * Finds where an item belongs in a queue that is sorted from last to first.
 * @param {Array<{ sortKey: string, isExtra: boolean }>} queue
 * @param {{ sortKey: string, isExtra: boolean }} item
 * @returns {number}
 */
function queuePosition(queue, item) {
  let low = 0;
  let high = queue.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (compareExpansion(queue[middle], item) > 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * package.json path: resolves direct and transitive dependencies from version ranges.
 *
 * The first version chosen for a package is its main version. Later ranges reuse it
 * when it fits; otherwise another version is added, like npm's nested copies. An
 * alias has a main version of its own, because npm installs it separately.
 *
 * The first version of a package is stored under its name, further ones under
 * `name@version`. Results carry `direct`, which is true for direct dependencies,
 * and `dependencies`, the ids of the packages they need.
 *
 * As in npm, packages are expanded in alphabetical order, main versions before
 * extra ones. Registry documents are requested as soon as a package is known, so
 * the fixed order costs little time. npm sometimes swaps a main version for one that
 * suits more packages; this is not done here, so an extra version can be listed.
 *
 * @param {Array<{ name: string, versionSpec: string|null, alias?: string }>} directDeps
 * @param {{ onProgress?: (msg: string) => void }} opts
 * @returns {Promise<Map<string, object>>}
 */
async function resolveFromRanges(directDeps, opts) {
  const { onProgress } = opts;
  const results = new Map();
  const documents = new Map();
  const mainVersions = new Map();
  const chosenVersions = new Map();
  const listedVersions = new Set();
  const requestedAhead = new Set();
  let isDone = false;
  const semaphore = new Semaphore(CONCURRENCY);

  /**
   * Requests a registry document once. Never rejects, so it can be awaited later. Old names
   * can differ only in capitals, so they are told apart.
   */
  function loadDocument(name) {
    if (!documents.has(name)) {
      documents.set(
        name,
        (async () => {
          await semaphore.acquire();
          try {
            if (isDone) return {};
            return { data: await fetchPackageInfo(name) };
          } catch (err) {
            return { error: err.message };
          } finally {
            semaphore.release();
          }
        })(),
      );
    }
    return documents.get(name);
  }

  const idOf = (result) => packageId(result.name, result.version);

  /** Picks a version for a range, remembering the answer because ranges repeat a lot. */
  function chooseVersion(name, versionSpec, data) {
    const cacheKey = `${name}@${versionSpec ?? ""}`;
    if (!chosenVersions.has(cacheKey)) {
      const { version } = resolveVersion(versionSpec, getVersionList(data), {
        distTags: getDistTags(data),
        isDeprecated: (v) => isDeprecated(data, v),
      });
      chosenVersions.set(cacheKey, version);
    }
    return chosenVersions.get(cacheKey);
  }

  /**
   * Requests a package and, as soon as it arrives, everything it needs. Packages are
   * placed in a fixed order, so without this each level would wait for the one before.
   * A version may turn out not to be used, so a few packages are requested in vain.
   */
  async function loadAhead({ name, versionSpec, installName }) {
    const key = normalizePackageName(name);
    const id = `${name}@${versionSpec ?? ""}`;
    if (requestedAhead.has(id) || isDone) return;
    const main = mainVersions.get(normalizePackageName(installName));
    if (main?.key === key && canReuseVersion(main.version, versionSpec)) return;
    requestedAhead.add(id);
    const { data } = await loadDocument(name);
    const version = data && chooseVersion(name, versionSpec, data);
    if (!version) return;
    for (const dep of dependenciesOf(data, version)) loadAhead(dep);
  }

  /**
   * Records one dependency.
   * Returns its package id, and what to expand next when a new package was added.
   */
  async function place({ name, versionSpec, installName }, direct) {
    const key = normalizePackageName(name);
    const installKey = normalizePackageName(installName);
    const main = mainVersions.get(installKey);
    // The same alias can stand for different packages in different places.
    if (main?.key === key && canReuseVersion(main.version, versionSpec)) return { id: main.id };

    const { data, error } = await loadDocument(name);
    if (!data) {
      if (!results.has(key)) {
        if (!error) onProgress?.(`  [warn] Package not found on npm registry: ${name}`);
        const result = error
          ? buildErrorResult(name, "error", error)
          : buildErrorResult(name, "not found", "Package not found on npm registry");
        results.set(key, { ...result, direct });
      }
      return { id: idOf(results.get(key)) };
    }

    const version = chooseVersion(name, versionSpec, data);
    if (version === null) {
      const errorKey = `${key}@${versionSpec}`;
      if (results.has(errorKey)) return { id: idOf(results.get(errorKey)) };
      const message = `No version matching "${versionSpec}" found on npm registry`;
      onProgress?.(`  [warn] ${name}: ${message}`);
      const errorResult = buildErrorResult(
        data.name ?? name,
        "not found",
        message,
        getReleaseCount(data),
      );
      results.set(errorKey, { ...errorResult, direct });
      return { id: idOf(errorResult) };
    }

    const result = buildResult(data, name, version);
    const id = idOf(result);
    if (!main) mainVersions.set(installKey, { key, version, id });
    const versionKey = `${key}@${version}`;
    if (listedVersions.has(versionKey)) return { id };

    const resultKey = results.has(key) ? versionKey : key;
    listedVersions.add(versionKey);
    onProgress?.(`  ${data.name ?? name} ${version}`);
    opts.loadCount?.(result.name);
    results.set(resultKey, { ...result, direct });

    const deps = dependenciesOf(data, version);
    for (const dep of deps) loadAhead(dep);
    return { id, next: { resultKey, sortKey: installKey, isExtra: Boolean(main), deps } };
  }

  const roots = directDeps
    .map(({ name, versionSpec, alias }) => ({
      ...resolveAlias(name, versionSpec),
      installName: alias ?? name,
    }))
    .sort((a, b) => nameOrder.compare(a.installName, b.installName));
  for (const root of roots) loadAhead(root);

  // Sorted from last to first, so that taking the next package is a cheap pop().
  const queue = [];
  const expand = async (deps, direct) => {
    const ids = new Set();
    for (const dep of deps) {
      const { id, next } = await place(dep, direct);
      ids.add(id);
      if (next) queue.splice(queuePosition(queue, next), 0, next);
    }
    return [...ids];
  };

  await expand(roots, true);
  while (queue.length > 0) {
    const { resultKey, deps } = queue.pop();
    const dependencies = await expand(deps, false);
    results.set(resultKey, { ...results.get(resultKey), dependencies });
  }

  isDone = true;
  return results;
}

/**
 * Resolves npm dependencies and returns registry metadata for each package.
 * Automatically selects the resolution path based on the input shape:
 *   - Items with a `version` property  → lock file path (metadata-only)
 *   - Items with a `versionSpec` property → package.json path (recursive)
 * Download counts come from another service, api.npmjs.org. They are requested in batches
 * while packages are still being resolved, and attached to each result unless `downloads`
 * is disabled. Packages that could not be resolved have no count.
 * @param {Array<{ name: string, version: string }|{ name: string, versionSpec: string|null }>} deps
 * @param {{ onProgress?: (msg: string) => void, downloads?: boolean }} [opts]
 * @param {boolean} [opts.downloads=true] - when false, skips the api.npmjs.org
 *   download-count pass (leaving `downloadsLastMonth` as null). Used by tests to
 *   avoid network calls.
 * @returns {Promise<Map<string, object>>}
 */
async function resolveDependencies(deps, opts = {}) {
  if (deps.length === 0) return new Map();
  const { downloads = true, onProgress } = opts;
  const resolve = "version" in deps[0] ? resolveFromLock : resolveFromRanges;
  if (!downloads) return resolve(deps, { onProgress });

  const counts = createBatchLoader(async (names) => {
    const onFailure = () =>
      onProgress?.("  [warn] npm did not answer in time, so some download counts are missing.");
    const found = await fetchDownloadCounts(names, { onFailure });
    return new Map(names.map((name) => [name, found.get(name.toLowerCase())]));
  }, { batchSize: COUNTS_BATCH });
  // Without a handler a failure would count as unhandled until it is awaited below.
  const loadCount = (name) => counts.load(name).catch(() => null);
  const results = await resolve(deps, { onProgress, loadCount });
  counts.flush();
  return new Map(
    await Promise.all(
      [...results].map(async ([key, result]) => [
        key,
        result.error ? result : { ...result, downloadsLastMonth: await loadCount(result.name) },
      ]),
    ),
  );
}

export { resolveDependencies };
