/**
 * Reads crate data from the crates.io JSON API and from Cargo's index.
 *
 * Release dates and download counts come from `https://crates.io/api/v1/crates/...`. No
 * authentication is required for read endpoints, but crates.io rejects requests without an identifying User-Agent (the
 * default Node.js agent gets an HTTP 403), so the CLI sets one. The web page must not:
 * Firefox and Safari ask the server for permission before sending that header, and
 * crates.io refuses, so no request would get through.
 *
 * API reference: https://crates.io/data-access
 *
 * Endpoints used:
 *   GET /api/v1/crates/{name}                            crate info + all versions
 *
 * Versions, features and dependencies come from Cargo's own index instead, one file per
 * crate. The JSON API leaves out the local names of renamed dependencies, which features
 * refer to, and it limits how fast one address may ask.
 *
 * Index format: https://doc.rust-lang.org/cargo/reference/registry-index.html
 */

import { fetchWithRetry } from "../util/http.js";

const CRATES_BASE = "https://crates.io/api/v1/crates";

/** Cargo's index, and its official copy on GitHub, which is updated with every release. */
const INDEX_BASE = "https://index.crates.io";
const INDEX_BASE_FOR_WEB_PAGES =
  "https://raw.githubusercontent.com/rust-lang/crates.io-index/master";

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
 * @param {{ onRetry?: (waitMs: number) => void, responseType?: 'json'|'text' }} opts
 *   `onRetry` is called before each wait
 * @returns {Promise<object|string|null>} null on 404; other failures throw
 */
async function request(url, { onRetry, responseType }) {
  const { host } = new URL(url);
  const startedAt = Date.now();
  try {
    const answer = await fetchWithRetry(url, {
      serviceName: "crates.io",
      headers: isWebPage() ? {} : { "User-Agent": CRATES_USER_AGENT },
      maxRetries: startedAt < (impatientUntil.get(host) ?? 0) ? 1 : PATIENT_ATTEMPTS,
      onRetry,
      responseType,
    });
    lastAnswerAt.set(host, Date.now());
    return answer;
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
 * Fetches the full crate record for `name` from crates.io.
 *
 * The response object has the shape `{ crate: {...}, versions: [...] }` plus
 * other sibling fields (`keywords`, `categories`, etc.) which we ignore. We
 * normalise the response to `{ crate, versions }` for the resolver's
 * convenience and return null on 404 / invalid name. Other failures throw, so a crate
 * that could not be loaded is not reported as one that does not exist.
 *
 * @param {string} name
 * @param {{ onRetry?: (waitMs: number) => void }} [opts]
 * @returns {Promise<{
 *   crate: { id: string, name: string, repository?: string, max_stable_version?: string, newest_version?: string, max_version?: string, updated_at?: string, recent_downloads?: number },
 *   versions: Array<{ num: string, created_at?: string, yanked?: boolean }>
 * }|null>}
 */
export async function fetchCrateInfo(name, opts = {}) {
  const encoded = encodedCrateName(name);
  if (!encoded) return null;

  const url = `${CRATES_BASE}/${encodeURIComponent(encoded)}`;
  const data = await request(url, opts);
  if (!data || typeof data !== "object") return null;

  const crateField = data.crate ?? {};
  const versionsField = Array.isArray(data.versions) ? data.versions : [];
  if (!crateField.name) return null;

  return { crate: crateField, versions: versionsField };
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
 * Fetches every published version of a crate, with features and dependencies.
 *
 * The index needs the exact name. When there is no such file, the JSON API is asked how
 * the crate is really spelled, because it treats `-` and `_` alike.
 *
 * @param {string} name
 * @param {{ onRetry?: (waitMs: number) => void }} [opts]
 * @returns {Promise<{ name: string, releases: Array<{
 *   version: string,
 *   features: Record<string, string[]>,
 *   dependencies: Array<{
 *     name: string, localName: string, requirement: string, kind: 'normal'|'build'|'dev',
 *     optional: boolean, features: string[], defaultFeatures: boolean
 *   }>
 * }> }|null>} `releases` leaves out yanked versions; `localName` is what the crate's own
 *   features call the dependency. Null when there is no such crate; other failures throw.
 */
export async function fetchCrateIndex(name, opts = {}) {
  if (!encodedCrateName(name)) return null;
  // index.crates.io does not allow requests from web pages.
  const base = isWebPage() ? INDEX_BASE_FOR_WEB_PAGES : INDEX_BASE;
  const text = await request(`${base}/${indexPath(name)}`, { ...opts, responseType: "text" });
  if (text === null) {
    const published = (await fetchCrateInfo(name, opts))?.crate.name;
    const isRespelled = published && published.toLowerCase() !== name.toLowerCase();
    return isRespelled ? fetchCrateIndex(published, opts) : null;
  }
  const entries = text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
  return {
    name: entries.at(-1)?.name ?? name,
    releases: entries
      .filter((entry) => !entry.yanked && (entry.v ?? 1) <= MAX_INDEX_FORMAT)
      .map(readIndexEntry),
  };
}

/**
 * Returns the publication date (YYYY-MM-DD) of a given version from the
 * crates.io versions array. Falls back to `"unknown"` when the version is
 * not in the array or has no `created_at` timestamp.
 * @param {Array<{ num: string, created_at?: string }>} versions
 * @param {string} version
 * @returns {string}
 */
export function getReleaseDate(versions, version) {
  if (!Array.isArray(versions)) return "unknown";
  const entry = versions.find((v) => v.num === version);
  if (!entry?.created_at) return "unknown";
  return String(entry.created_at).slice(0, 10);
}

/**
 * Returns the date of the earliest published version of a crate (YYYY-MM-DD).
 * Iterates the `versions` array's `created_at` timestamps so we do not depend
 * on the response being in any particular order.
 * Yanked versions are still considered — the question is "when did the crate
 * first appear on crates.io", not "what is its first non-yanked release".
 * @param {Array<{ created_at?: string }>} versions
 * @returns {string}
 */
export function getFirstReleaseDate(versions) {
  if (!Array.isArray(versions) || versions.length === 0) return "unknown";
  const times = versions
    .map((v) => v.created_at)
    .filter(Boolean)
    .sort();
  return times.length === 0 ? "unknown" : String(times[0]).slice(0, 10);
}

/**
 * Returns the total number of non-yanked published versions for a crate.
 * Mirrors the popularity-proxy semantics used by the PyPI and Go resolvers.
 * @param {Array<{ yanked?: boolean }>} versions
 * @returns {number}
 */
export function getReleaseCount(versions) {
  if (!Array.isArray(versions)) return 0;
  return versions.filter((v) => !v.yanked).length;
}

/**
 * Returns a crate's recent download count as reported by crates.io.
 *
 * crates.io's `recent_downloads` field counts downloads over the **last 90
 * days** (introduced by RFC 1824), which is distinct from the all-time
 * `downloads` field. The value comes free with the crate record fetched by
 * `fetchCrateInfo`, so surfacing it costs no extra request.
 *
 * Returns a non-negative integer, or `null` when the field is missing or not a
 * finite non-negative number — e.g. a brand-new crate that has no recent
 * download aggregate yet. Mirrors the `null`-means-unavailable convention used
 * by the Python download-stats path so the shared formatter renders a dash.
 *
 * @param {{ recent_downloads?: number }} crate - the `crate` object from fetchCrateInfo
 * @returns {number|null}
 */
export function getRecentDownloads(crate) {
  if (!crate || typeof crate !== "object") return null;
  const value = crate.recent_downloads;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}
