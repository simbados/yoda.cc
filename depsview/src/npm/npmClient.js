/**
 * npm registry API client.
 * Uses the public registry at https://registry.npmjs.org.
 * Maintains an in-memory cache to avoid duplicate requests within one run.
 * Implements exponential-backoff retry for 429 responses.
 */

import { fetchCached } from "../util/http.js";

const REGISTRY = "https://registry.npmjs.org";

/** A name as opposed to an address or a path. Old names can contain unusual characters. */
const PACKAGE_NAME = /^(?:@[^/@\s:?#%]+\/)?[^./@\s:?#%][^/@\s:?#%]*$/;

/** @type {Map<string, object|null>} */
const cache = new Map();

/**
 * Encodes a package name for use as a registry URL segment.
 * Scoped packages (@scope/name) have their slash encoded as %2F so the URL
 * is unambiguous: https://registry.npmjs.org/@scope%2Fname
 * @param {string} name
 * @returns {string}
 */
function encodePackageName(name) {
  return name.startsWith("@") ? name.replace("/", "%2F") : name;
}

/**
 * Keeps the parts of a registry document that are used here. Documents can have many
 * megabytes, mostly readme texts and file lists.
 * @param {object} data - npm registry package document
 * @returns {object} document with name, dist-tags, time and, per version, dependencies and deprecated
 */
function selectUsedParts(data) {
  if (!data || typeof data !== "object") return data;
  const versions = Object.entries(data.versions ?? {}).map(([version, entry]) => [
    version,
    {
      ...(entry?.dependencies && { dependencies: entry.dependencies }),
      ...(entry?.deprecated && { deprecated: true }),
    },
  ]);
  return {
    name: data.name,
    "dist-tags": data["dist-tags"],
    versions: Object.fromEntries(versions),
    time: data.time,
  };
}

/**
 * Fetches what is known about a package from the npm registry: all versions, dist-tags,
 * and a `time` object mapping every version string to its ISO publish timestamp.
 * Results are cached by exact name, because old names can differ only in capitals
 * (JSONStream and jsonstream are two packages).
 * @param {string} name - package name (scoped or plain)
 * @returns {Promise<object|null>} registry document, or null if not found. Addresses and
 *   paths are not looked up
 */
async function fetchPackageInfo(name) {
  if (!PACKAGE_NAME.test(name)) return null;
  if (cache.has(name)) return cache.get(name);
  const data = await fetchCached(`${REGISTRY}/${encodePackageName(name)}`, {
    serviceName: "npm registry",
    select: selectUsedParts,
  });
  cache.set(name, data);
  return data;
}

/**
 * Returns all published version strings for a package.
 * @param {object} packageData - npm registry package document
 * @returns {string[]}
 */
function getVersionList(packageData) {
  return Object.keys(packageData?.versions ?? {});
}

/**
 * Returns the package's dist-tags, e.g. { latest: "1.3.0", next: "2.0.0-rc.1" }.
 * @param {object} packageData - npm registry package document
 * @returns {Record<string, string>}
 */
function getDistTags(packageData) {
  return packageData?.["dist-tags"] ?? {};
}

/**
 * Returns whether the author marked a version as deprecated.
 * @param {object} packageData - npm registry package document
 * @param {string} version
 * @returns {boolean}
 */
function isDeprecated(packageData, version) {
  return Boolean(packageData?.versions?.[version]?.deprecated);
}

/**
 * Returns the publish date for a specific version as "YYYY-MM-DD".
 * Uses the `time` object in the registry document.
 * @param {object} packageData
 * @param {string} version
 * @returns {string} ISO date string or "unknown"
 */
function getReleaseDate(packageData, version) {
  const ts = packageData?.time?.[version];
  return ts ? ts.split("T")[0] : "unknown";
}

/**
 * Returns the date the package was first published as "YYYY-MM-DD".
 * Prefers `time.created`; falls back to the earliest version timestamp.
 * @param {object} packageData
 * @returns {string} ISO date string or "unknown"
 */
function getFirstReleaseDate(packageData) {
  const time = packageData?.time;
  if (!time) return "unknown";
  if (time.created) return time.created.split("T")[0];
  const times = Object.entries(time)
    .filter(([k]) => k !== "modified" && k !== "created")
    .map(([, v]) => v)
    .filter(Boolean)
    .sort();
  return times.length > 0 ? times[0].split("T")[0] : "unknown";
}

/**
 * Returns the total number of published versions for a package.
 * @param {object} packageData
 * @returns {number}
 */
function getReleaseCount(packageData) {
  return Object.keys(packageData?.versions ?? {}).length;
}

/**
 * Clears the in-memory cache. For use in tests only.
 */
function _clearCache() {
  cache.clear();
}

export {
  fetchPackageInfo,
  getVersionList,
  getDistTags,
  isDeprecated,
  getReleaseDate,
  getFirstReleaseDate,
  getReleaseCount,
  _clearCache,
};
