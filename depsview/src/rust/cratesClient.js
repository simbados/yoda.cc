/**
 * Reads crate data from Cargo's index and the crates.io JSON API.
 *
 * Versions, release dates, features and dependencies come from Cargo's index, one file per
 * crate. It is made for many requests, unlike the JSON API, which is slow and limits how
 * fast one address may ask. Index format:
 * https://doc.rust-lang.org/cargo/reference/registry-index.html
 *
 * The JSON API (https://crates.io/data-access) is only asked for
 *
 *   GET /api/v1/crates?ids[]={name}&ids[]=…   download counts of many crates at once
 *   GET /api/v1/crates/{name}                 how a crate is really spelled
 *
 * No authentication is required, but crates.io rejects requests without an identifying
 * User-Agent (the default Node.js agent gets an HTTP 403), so the CLI sets one. The web
 * page must not: Firefox and Safari ask the server for permission before sending that
 * header, and crates.io refuses, so no request would get through.
 */

import { fetchCached, fetchEachCached } from "../util/http.js";

const CRATES_BASE = "https://crates.io/api/v1/crates";

/** Cargo's index, and its official copy on GitHub, which is updated with every release. */
const INDEX_BASE = "https://index.crates.io";
const INDEX_BASE_FOR_WEB_PAGES =
  "https://raw.githubusercontent.com/rust-lang/crates.io-index/master";

/** Download counts are a bonus, so a rate limit must not hold back the results for long. */
const QUICK_RETRY = { maxRetries: 2, maxRetryAfterMs: 2000 };

/** The counts cover 90 days, so they may be a few hours old. */
const DOWNLOADS_FRESH_MS = 6 * 60 * 60 * 1000;

/** Newest index entry format understood here; Cargo skips newer ones as well. */
const MAX_INDEX_FORMAT = 2;

/**
 * User-Agent sent on every crates.io request. crates.io's data-access policy
 * requires an identifying agent with a contact URL; requests using the default
 * runtime agent are answered with HTTP 403. Points at the GitHub repo rather
 * than the website because a CLI user (the only runtime where this header is
 * actually applied) is not using the web app.
 */
const CRATES_USER_AGENT = "depsview (https://github.com/simbados/yoda.cc)";

/**
 * Tells whether this code runs in a web page.
 * @returns {boolean}
 */
function isWebPage() {
  return typeof document !== "undefined";
}

/**
 * Attempts per request, waiting 1 second, then twice as long each time. crates.io limits
 * how fast one address may ask, and projects with a few hundred crates can reach that
 * limit; it was seen to last up to about two minutes. Its refusals carry no CORS headers, so a browser reports
 * them as network errors.
 */
const PATIENT_ATTEMPTS = 8;

/** A request that failed after at least this long had used up its attempts. */
const GAVE_UP_AFTER_MS = 90_000;

/** How long later requests fail at once after one has used up its attempts. */
const IMPATIENT_FOR_MS = 60_000;

const impatientUntil = new Map();
const lastAnswerAt = new Map();

/**
 * Sends a request to crates.io or its index, waiting out a rate limit. When crates.io stays
 * unreachable, only the requests already waiting are retried and later ones fail at
 * once, so a scan without a connection does not wait for every single crate.
 * @param {string} url
 * @param {object} opts - `onRetry` is called before each wait; others see fetchCached
 * @returns {Promise<object|string|null>} null on 404; other failures throw
 */
async function request(url, { onRetry, ...options }) {
  const { host } = new URL(url);
  const startedAt = Date.now();
  try {
    return await fetchCached(url, {
      serviceName: "crates.io",
      headers: isWebPage() ? {} : { "User-Agent": CRATES_USER_AGENT },
      maxRetries: startedAt < (impatientUntil.get(host) ?? 0) ? 1 : PATIENT_ATTEMPTS,
      onRetry,
      // Answers from the cache do not show that the server can be reached.
      onAnswer: () => lastAnswerAt.set(host, Date.now()),
      ...options,
    });
  } catch (err) {
    const isHostSilent = (lastAnswerAt.get(host) ?? 0) < startedAt;
    if (isHostSilent && Date.now() - startedAt > GAVE_UP_AFTER_MS) {
      impatientUntil.set(host, Date.now() + IMPATIENT_FOR_MS);
    }
    throw err;
  }
}

/**
 * Validates a crate name for safe interpolation into a crates.io URL.
 * Crate names accept only ASCII letters, digits, `-`, and `_`. Returns null
 * when the name fails validation so callers can treat the package as "not
 * found" rather than constructing a malformed URL.
 * @param {string} name
 * @returns {string|null}
 */
function encodedCrateName(name) {
  if (typeof name !== "string" || name.length === 0) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return null;
  return name;
}

/**
 * Finds out how a crate is really spelled. The JSON API treats `-` and `_` alike.
 * @param {string} name
 * @param {{ onRetry?: (waitMs: number) => void }} [opts]
 * @returns {Promise<string|null>} null when there is no such crate; other failures throw, so
 *   a crate that could not be loaded is not reported as one that does not exist
 */
export async function fetchCrateSpelling(name, opts = {}) {
  const encoded = encodedCrateName(name);
  if (!encoded) return null;
  const data = await request(`${CRATES_BASE}/${encodeURIComponent(encoded)}`, opts);
  return typeof data?.crate?.name === "string" ? data.crate.name : null;
}

/**
 * Fetches the downloads of the last 90 days for many crates at once.
 * @param {string[]} names - exact names, at most 100
 * @param {{ onFailure?: (err: Error) => void }} [opts] - called when the request failed
 * @returns {Promise<Map<string, number|null>>} by name; crates without an answer are left out
 */
export async function fetchRecentDownloads(names, { onFailure } = {}) {
  const known = names.filter(encodedCrateName);
  if (known.length === 0) return new Map();
  const urlOf = (list) =>
    `${CRATES_BASE}?${list.map((name) => `ids[]=${encodeURIComponent(name)}`).join("&")}&per_page=100`;
  return fetchEachCached(known, {
    urlOf: (name) => urlOf([name]),
    freshMs: DOWNLOADS_FRESH_MS,
    load: async (missing) => {
      try {
        const data = await request(urlOf(missing), { ...QUICK_RETRY, isKept: false });
        const crates = Array.isArray(data?.crates) ? data.crates : [];
        return new Map(crates.map((crate) => [crate.name, getRecentDownloads(crate)]));
      } catch (err) {
        onFailure?.(err);
        return null;
      }
    },
  });
}

/**
 * Builds the path of a crate's index file: `1/a`, `2/ab`, `3/a/abc` or `ab/cd/abcdef`.
 * @param {string} name - valid crate name
 * @returns {string}
 */
function indexPath(name) {
  const lower = name.toLowerCase();
  if (lower.length <= 2) return `${lower.length}/${lower}`;
  if (lower.length === 3) return `3/${lower[0]}/${lower}`;
  return `${lower.slice(0, 2)}/${lower.slice(2, 4)}/${lower}`;
}

/**
 * Keeps the strings of an array and drops everything else.
 * @param {unknown} value
 * @returns {string[]}
 */
function stringsOf(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

/**
 * Converts one line of an index file.
 * @param {object} entry
 * @returns {{ version: string, features: Record<string, string[]>, dependencies: Array<object> }}
 */
function readIndexEntry(entry) {
  const features = { ...entry.features, ...entry.features2 };
  return {
    version: entry.vers,
    features: Object.fromEntries(
      Object.entries(features).map(([name, values]) => [name, stringsOf(values)]),
    ),
    dependencies: (Array.isArray(entry.deps) ? entry.deps : []).map((dep) => ({
      name: String(dep.package ?? dep.name),
      localName: String(dep.name),
      requirement: String(dep.req ?? ""),
      kind: dep.kind === "build" || dep.kind === "dev" ? dep.kind : "normal",
      optional: Boolean(dep.optional),
      features: stringsOf(dep.features),
      defaultFeatures: dep.default_features !== false,
    })),
  };
}

/**
 * Reads an index file.
 * @param {string} text - one JSON object per line and version
 * @returns {{ name: string|undefined, releases: Array<object>, dates: Record<string, string|null> }}
 *   see fetchCrateIndex
 */
function readIndexFile(text) {
  const entries = text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
  return {
    name: entries.at(-1)?.name,
    releases: entries
      .filter((entry) => !entry.yanked && (entry.v ?? 1) <= MAX_INDEX_FORMAT)
      .map(readIndexEntry),
    dates: Object.fromEntries(
      entries.map(({ vers, pubtime }) => [
        vers,
        typeof pubtime === "string" ? pubtime.slice(0, 10) : null,
      ]),
    ),
  };
}

/**
 * Fetches every published version of a crate, with dates, features and dependencies.
 * The index needs the exact name. When there is no such file, the JSON API is asked how
 * the crate is really spelled.
 * @param {string} name
 * @param {{ onRetry?: (waitMs: number) => void }} [opts]
 * @returns {Promise<{ name: string, releases: Array<{
 *   version: string,
 *   features: Record<string, string[]>,
 *   dependencies: Array<{
 *     name: string, localName: string, requirement: string, kind: 'normal'|'build'|'dev',
 *     optional: boolean, features: string[], defaultFeatures: boolean
 *   }>
 * }>, dates: Record<string, string|null> }|null>} `releases` leaves out yanked versions;
 *   `dates` has the release date (YYYY-MM-DD) of every version, including yanked ones;
 *   `localName` is what the crate's own features call the dependency. Null when there is
 *   no such crate; other failures throw.
 */
export async function fetchCrateIndex(name, opts = {}) {
  if (!encodedCrateName(name)) return null;
  // index.crates.io does not allow requests from web pages.
  const base = isWebPage() ? INDEX_BASE_FOR_WEB_PAGES : INDEX_BASE;
  const index = await request(`${base}/${indexPath(name)}`, {
    ...opts,
    responseType: "text",
    select: readIndexFile,
  });
  if (index === null) {
    const published = await fetchCrateSpelling(name, opts);
    const isRespelled = published && published.toLowerCase() !== name.toLowerCase();
    return isRespelled ? fetchCrateIndex(published, opts) : null;
  }
  return { ...index, name: index.name ?? name };
}

/**
 * Returns the release date of a version.
 * @param {Record<string, string|null>} dates - from fetchCrateIndex
 * @param {string} version
 * @returns {string} YYYY-MM-DD or "unknown"
 */
export function getReleaseDate(dates, version) {
  return (Object.hasOwn(dates, version) && dates[version]) || "unknown";
}

/**
 * Returns the date of the first published version. Yanked versions count, because the
 * question is when the crate first appeared.
 * @param {Record<string, string|null>} dates - from fetchCrateIndex
 * @returns {string} YYYY-MM-DD or "unknown"
 */
export function getFirstReleaseDate(dates) {
  return Object.values(dates).filter(Boolean).sort()[0] ?? "unknown";
}

/**
 * Counts the published versions. Yanked versions count, as they do for npm and Python.
 * @param {Record<string, string|null>} dates - from fetchCrateIndex
 * @returns {number}
 */
export function getReleaseCount(dates) {
  return Object.keys(dates).length;
}

/**
 * Returns a crate's recent download count as reported by crates.io.
 *
 * crates.io's `recent_downloads` field counts downloads over the **last 90
 * days** (introduced by RFC 1824), which is distinct from the all-time
 * `downloads` field.
 *
 * Returns a non-negative integer, or `null` when the field is missing or not a
 * finite non-negative number — e.g. a brand-new crate that has no recent
 * download aggregate yet. Mirrors the `null`-means-unavailable convention used
 * by the Python download-stats path so the shared formatter renders a dash.
 *
 * @param {{ recent_downloads?: number }} crate - a crate of the JSON API
 * @returns {number|null}
 */
function getRecentDownloads(crate) {
  if (!crate || typeof crate !== "object") return null;
  const value = crate.recent_downloads;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}
