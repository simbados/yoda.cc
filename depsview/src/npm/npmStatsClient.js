/**
 * Fetches last-month download counts from api.npmjs.org, up to 128 packages per request.
 *
 * Scoped packages (@scope/name) are left out: npm rejects them in bulk requests, and one
 * request per package hits the rate limit on large trees. Their count is null, like every
 * count that cannot be fetched, and is shown as a dash.
 *
 * Browser-safe — no Node.js imports.
 */

import { fetchWithRetry } from "../util/http.js";
import { Semaphore } from "../util/semaphore.js";

/** Base URL of the npm downloads API. */
const STATS_BASE = "https://api.npmjs.org/downloads/point/last-month";

/** Max package names the bulk endpoint accepts in a single request. */
const BULK_CHUNK = 128;

/** Concurrency limit for stats requests, matching the registry client. */
const CONCURRENCY = 10;

/** @type {Map<string, number|null>} cache keyed by lowercased package name */
const cache = new Map();

/**
 * Reads the count of one download record.
 * @param {{ downloads?: number }|null|undefined} entry
 * @returns {number|null} null when there is no valid count
 */
function getDownloadCount(entry) {
  if (!entry || typeof entry !== "object") return null;
  const value = entry.downloads;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

/**
 * Splits an array into fixed-size chunks.
 * @template T
 * @param {T[]} arr
 * @param {number} size - chunk length (must be >= 1)
 * @returns {T[][]}
 */
function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * Fetches last-month download counts. Counts are cached for the whole run.
 * @param {string[]} names - npm package names, in any case, duplicates allowed
 * @param {{ baseUrl?: string }} [opts] - baseUrl is for tests only
 * @returns {Promise<Map<string, number|null>>} lowercased name → count or null
 */
async function fetchDownloadCounts(names, { baseUrl = STATS_BASE } = {}) {
  if (!baseUrl.startsWith("https://")) {
    throw new Error(`fetchDownloadCounts: baseUrl must use https, got: ${baseUrl}`);
  }

  /** @type {Map<string, number|null>} result for the requested names */
  const out = new Map();

  // De-duplicate to lowercased keys, remembering one original spelling for the
  // request URL. Cached names skip the network entirely.
  const toFetch = new Map(); // lowercased key → original name
  for (const name of names) {
    if (typeof name !== "string" || name.length === 0) continue;
    const key = name.toLowerCase();
    if (cache.has(key)) {
      out.set(key, cache.get(key));
      continue;
    }
    if (!toFetch.has(key)) toFetch.set(key, name);
  }
  if (toFetch.size === 0) return out;

  /**
   * Stores a resolved count in both the cache and the return map.
   * @param {string} key
   * @param {number|null} value
   */
  function record(key, value) {
    cache.set(key, value);
    out.set(key, value);
  }

  const unscoped = [];
  for (const [key, original] of toFetch) {
    if (original.startsWith("@")) record(key, null);
    else unscoped.push([key, original]);
  }
  if (unscoped.length === 0) return out;

  const semaphore = new Semaphore(CONCURRENCY);
  const tasks = [];

  // Bulk path: unscoped packages, up to BULK_CHUNK per request.
  for (const batch of chunk(unscoped, BULK_CHUNK)) {
    tasks.push(
      (async () => {
        const path = batch.map(([, original]) => encodeURIComponent(original)).join(",");
        await semaphore.acquire();
        let data;
        try {
          data = await fetchWithRetry(`${baseUrl}/${path}`, {
            serviceName: "npm downloads",
            throwOnError: false,
          });
        } finally {
          semaphore.release();
        }

        // A single-element batch returns the flat point shape ({ downloads,
        // package }) rather than a keyed object; handle both.
        const single = batch.length === 1;
        for (const [key, original] of batch) {
          const entry = single ? data : data?.[original];
          record(key, getDownloadCount(entry));
        }
      })(),
    );
  }

  await Promise.all(tasks);
  return out;
}

/**
 * Clears the in-memory cache. Intended for use in tests only so that each test
 * starts from a clean state and cache hits do not mask fetch behaviour.
 */
function _clearCache() {
  cache.clear();
}

export { fetchDownloadCounts, getDownloadCount, _clearCache };
