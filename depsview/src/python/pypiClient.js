/**
 * PyPI JSON API client.
 * Fetches package metadata using the native fetch API (Node ≥18).
 * Maintains an in-memory cache to avoid duplicate requests during a single run.
 * Implements exponential-backoff retry for 429 responses.
 */

import { fetchCached } from "../util/http.js";

/** @type {Map<string, object|null>} In-memory cache keyed by "name" or "name@version" */
const cache = new Map();

const PYPI_BASE = "https://pypi.org/pypi";

/**
 * Normalizes a Python package name to its PyPI canonical form:
 * lowercase with all runs of `[-_.]` collapsed to a single `-`.
 * Required so that `Requests`, `requests`, and `requests_` all hit the same cache entry.
 * @param {string} name - raw package name
 * @returns {string} normalized name
 */
function normalizePackageName(name) {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

/**
 * Tells whether a normalised name can be a package at all. Anything else is not sent to PyPI,
 * because it could be a path or an address with a password in it.
 * @param {string} name
 * @returns {boolean}
 */
function isPackageName(name) {
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name);
}

/**
 * Keeps the parts of a package's metadata that are used here. A package can list thousands
 * of files, but only the first upload of each version and whether all were withdrawn matter.
 * @param {object} data - PyPI JSON object
 * @returns {object} the same shape, with at most one file per version
 */
function selectUsedParts(data) {
  if (!data || typeof data !== "object") return data;
  const { name, version, requires_dist } = data.info ?? {};
  const releases = Object.entries(data.releases ?? {}).map(([release, files]) => {
    if (!Array.isArray(files) || files.length === 0) return [release, []];
    const upload_time = files.map((file) => file.upload_time).filter(Boolean).sort()[0];
    return [release, [{ upload_time, yanked: files.every((file) => file.yanked) }]];
  });
  return { info: { name, version, requires_dist }, releases: Object.fromEntries(releases) };
}

/**
 * Fetches the full metadata for a package's latest release from PyPI.
 * The response contains all published version strings, `info.requires_dist` for the
 * latest version, and a `releases` object mapping each version to its upload metadata.
 * Results are cached by normalized package name.
 * @param {string} packageName - package name (case-insensitive)
 * @returns {Promise<object|null>} PyPI package JSON, or null if the package does not exist
 */
async function fetchPackageInfo(packageName) {
  const key = normalizePackageName(packageName);
  if (!isPackageName(key)) return null;
  if (cache.has(key)) return cache.get(key);

  const data = await fetchCached(`${PYPI_BASE}/${encodeURIComponent(key)}/json`, {
    serviceName: "PyPI",
    select: selectUsedParts,
  });
  cache.set(key, data);
  return data;
}

/**
 * Fetches metadata for a specific version of a package from PyPI.
 * Used to obtain the correct `requires_dist` when the resolved version differs from the latest.
 * Results are cached by "normalizedName@version".
 * @param {string} packageName - package name (case-insensitive)
 * @param {string} version - exact version string, e.g. "2.31.0"
 * @returns {Promise<object|null>} PyPI version JSON, or null if not found
 */
async function fetchVersionInfo(packageName, version) {
  const normName = normalizePackageName(packageName);
  if (!isPackageName(normName) || !version || version === "." || version === "..") {
    return null;
  }
  const key = `${normName}@${version}`;
  if (cache.has(key)) return cache.get(key);

  const data = await fetchCached(
    `${PYPI_BASE}/${encodeURIComponent(normName)}/${encodeURIComponent(version)}/json`,
    {
      serviceName: "PyPI",
      isImmutable: true,
      select: (body) => (body?.info ? { info: { requires_dist: body.info.requires_dist } } : null),
      isUsable: (selected) => selected !== null,
    },
  );
  cache.set(key, data);
  return data;
}

/**
 * Extracts all published version strings for a package from its PyPI JSON data.
 * Versions whose release file list is empty are excluded (deleted or placeholder entries).
 * @param {object} packageData - PyPI JSON object returned by fetchPackageInfo
 * @returns {string[]} array of version strings
 */
function getVersionList(packageData) {
  if (!packageData?.releases) return [];
  return Object.entries(packageData.releases)
    .filter(([, files]) => Array.isArray(files) && files.length > 0)
    .map(([v]) => v);
}

/**
 * Lists the versions their authors withdrew ("yanked"). PyPI keeps them for projects that
 * already use them, but installers do not choose them.
 * @param {object} packageData - PyPI JSON object returned by fetchPackageInfo
 * @returns {Set<string>}
 */
function getYankedVersions(packageData) {
  return new Set(
    getVersionList(packageData).filter((v) => packageData.releases[v].every((file) => file.yanked)),
  );
}

/**
 * Determines the release date for a specific package version.
 * Takes the earliest `upload_time` among all distribution files (sdist, wheel, etc.)
 * for that version, which represents when the version first became available.
 * @param {object} packageData - PyPI JSON object returned by fetchPackageInfo
 * @param {string} version - exact version string to look up
 * @returns {string} ISO date string like "2023-05-22", or "unknown" if no data exists
 */
function getReleaseDate(packageData, version) {
  const files = packageData?.releases?.[version];
  if (!Array.isArray(files) || files.length === 0) return "unknown";
  const times = files
    .map((f) => f.upload_time)
    .filter(Boolean)
    .sort();
  return times.length > 0 ? times[0].split("T")[0] : "unknown";
}

/**
 * Counts the total number of published releases for a package.
 * Only versions that have at least one distribution file are counted;
 * deleted or placeholder entries with an empty file list are excluded.
 * Used as a popularity proxy since PyPI does not expose download counts in its JSON API.
 * @param {object} packageData - PyPI JSON object returned by fetchPackageInfo
 * @returns {number} total number of published versions with at least one file
 */
function getReleaseCount(packageData) {
  if (!packageData?.releases) return 0;
  return Object.values(packageData.releases).filter(
    (files) => Array.isArray(files) && files.length > 0,
  ).length;
}

/**
 * Determines the date of the very first published release of a package.
 * Flattens all distribution files across every version in the `releases` object,
 * sorts their `upload_time` values ascending, and returns the date portion of the
 * earliest one. This is the package's birthday on PyPI regardless of which version
 * is currently being resolved.
 * @param {object} packageData - PyPI JSON object returned by fetchPackageInfo
 * @returns {string} ISO date string like "2011-02-14", or "unknown" if no data exists
 */
function getFirstReleaseDate(packageData) {
  if (!packageData?.releases) return "unknown";
  const times = Object.values(packageData.releases)
    .flat()
    .map((f) => f.upload_time)
    .filter(Boolean)
    .sort();
  return times.length > 0 ? times[0].split("T")[0] : "unknown";
}

export {
  fetchPackageInfo,
  fetchVersionInfo,
  getVersionList,
  getYankedVersions,
  getReleaseDate,
  getReleaseCount,
  getFirstReleaseDate,
  normalizePackageName,
};
